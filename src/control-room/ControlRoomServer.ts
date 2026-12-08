import fastifySse from "@fastify/sse";
import fastifyStatic from "@fastify/static";
import {
	fastify,
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
	type InjectOptions,
	type LightMyRequestResponse,
} from "fastify";
import { ApiPath, SNAPSHOT_EVENT } from "@/control-room/ControlRoomApi";
import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";
import type { CameraStill, ControlRoomSource } from "@/control-room/ControlRoomSource";
import { parseSitePlan, type SitePlan } from "@/control-room/SitePlan";
import { SnapshotBroadcast } from "@/control-room/SnapshotBroadcast";

/** Listen on every interface: the server runs in a container and is reached from the control-room network. */
const LISTEN_HOST = "0.0.0.0";

/** Shortest gap between two snapshots pushed to a browser (at most four per second). */
const SNAPSHOT_INTERVAL_MS = 250;

/**
 * Content-Security-Policy for every response: the page may load nothing from anywhere but this
 * server, which enforces the isolated-network rule in the browser as well as in the sources.
 */
const PAGE_POLICY =
	"default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Content-Security-Policy for relayed camera stills: they are SVG from another host, so if one is
 * opened directly it must not run scripts or load anything; inline styles are how SVG stills draw.
 */
const STILL_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/** Camera-host paths the still proxy relays: one leading slash, then path-safe characters only. */
const STILL_PATH = /^\/[\w\-./]+$/;

/** Path segment that would climb out of the camera host's still folder. */
const PARENT_SEGMENT = "..";

/** HTTP status codes this server answers with explicitly. */
enum HttpStatus {
	NoContent = 204,
	BadRequest = 400,
	NotFound = 404,
	BadGateway = 502,
}

/** Raised when the engine cannot fetch a still from the camera host; Fastify answers 502 with it. */
class CameraHostError extends Error {
	public readonly statusCode = HttpStatus.BadGateway;
}

/** Route parameters of the acknowledge action. */
interface AcknowledgeRequest {
	Params: { id: string };
}

/** Route parameters of the still proxy: everything after the prefix. */
interface StillRequest {
	Params: { "*": string };
}

/** How to build a {@link ControlRoomServer}. */
export interface ControlRoomServerOptions {
	source: ControlRoomSource;
	/** Absolute folder holding `index.html`, `styles.css` and the bundled client (`dist/web` in a build). */
	webRoot: string;
	/** Whether Fastify logs each request as JSON on stdout. */
	logger: boolean;
}

/**
 * The control-room web server: serves the page, the site plan and the snapshot, pushes every change
 * to the browsers over SSE, relays camera stills, and forwards acknowledgements to the engine.
 * Create it with {@link create}, then {@link start} it; {@link stop} releases the port and the source.
 */
export class ControlRoomServer {
	private readonly app: FastifyInstance;

	private readonly broadcast: SnapshotBroadcast;

	/**
	 * @param source The engine.
	 * @param sitePlan The validated site plan.
	 * @param logger Whether Fastify logs requests.
	 */
	private constructor(
		private readonly source: ControlRoomSource,
		private readonly sitePlan: SitePlan,
		logger: boolean,
	) {
		this.app = fastify({ logger, forceCloseConnections: true });
		this.broadcast = new SnapshotBroadcast(source, SNAPSHOT_INTERVAL_MS);
	}

	/**
	 * Builds the server and validates the site plan, so a bad plan fails before anything listens.
	 * @param options Source, web folder and logging.
	 * @throws {Error} If the source's site plan is not one the map can draw.
	 */
	public static async create(options: ControlRoomServerOptions): Promise<ControlRoomServer> {
		const sitePlan = parseSitePlan(options.source.siteGeoJson());
		const server = new ControlRoomServer(options.source, sitePlan, options.logger);

		await server.register(options.webRoot);

		return server;
	}

	/**
	 * Starts listening on every interface.
	 * @param port TCP port; 0 picks a free one.
	 * @returns The address the server listens on, as Fastify reports it.
	 */
	public async start(port: number): Promise<string> {
		return this.app.listen({ port, host: LISTEN_HOST });
	}

	/** Lets go of the source, closes every open event stream and releases the port. */
	public async stop(): Promise<void> {
		this.broadcast.close();
		await this.app.close();
	}

	/**
	 * Sends a request through the server without a socket, for tests.
	 * @param options Method, URL, headers and body of the request.
	 */
	public async inject(options: InjectOptions): Promise<LightMyRequestResponse> {
		return this.app.inject(options);
	}

	/**
	 * Registers the plugins and every route.
	 * @param webRoot Folder of the page and the bundled client.
	 */
	private async register(webRoot: string): Promise<void> {
		const { app, source } = this;

		app.addHook("onRequest", (_request, reply, done) => {
			reply.header("content-security-policy", PAGE_POLICY);
			done();
		});

		await app.register(fastifySse);
		await app.register(fastifyStatic, { root: webRoot });

		app.get(ApiPath.Health, (_request, reply) => reply.send({ status: "ok" }));
		app.get(ApiPath.Site, (_request, reply) => reply.send(this.sitePlan));
		app.get(ApiPath.Snapshot, (_request, reply) => reply.send(source.snapshot()));
		app.get(ApiPath.Events, { sse: "only" }, (request, reply) => this.streamSnapshots(request, reply));
		app.post<AcknowledgeRequest>(ApiPath.AcknowledgeRoute, (request, reply) => this.acknowledge(request, reply));
		app.get<StillRequest>(`${ApiPath.Stills}/*`, (request, reply) => this.relayStill(request, reply));
	}

	/**
	 * Keeps an SSE stream open: the current snapshot at once, then every throttled change until the
	 * browser goes away.
	 * @param request The stream request, for logging.
	 * @param reply The SSE reply.
	 */
	private async streamSnapshots(request: FastifyRequest, reply: FastifyReply): Promise<void> {
		reply.sse.keepAlive();
		reply.sse.onClose(
			this.broadcast.add((snapshot) => {
				this.push(reply, snapshot).catch((error: unknown) => {
					request.log.error({ err: error }, "Could not push a snapshot; closing the stream");
					reply.sse.close();
				});
			}),
		);
		await this.push(reply, this.source.snapshot());
	}

	/**
	 * Writes one snapshot event to a stream.
	 * @param reply An open SSE reply.
	 * @param snapshot The snapshot to send.
	 */
	private async push(reply: FastifyReply, snapshot: ControlRoomSnapshot): Promise<void> {
		await reply.sse.send({ event: SNAPSHOT_EVENT, data: snapshot });
	}

	/**
	 * Forwards an acknowledgement for an incident present in the current snapshot.
	 * @param request Carries the incident id.
	 * @param reply 204 when forwarded, 404 for an unknown incident.
	 */
	private acknowledge(request: FastifyRequest<AcknowledgeRequest>, reply: FastifyReply): FastifyReply {
		const { id } = request.params;
		const known = this.source.snapshot().incidents.some((incident) => incident.incident_id === id);

		if (!known) {
			return reply.code(HttpStatus.NotFound).send({ error: `No incident "${id}" in the current snapshot` });
		}

		this.source.acknowledge(id);

		return reply.code(HttpStatus.NoContent).send();
	}

	/**
	 * Relays a camera still fetched by the engine, under a policy that keeps the SVG inert.
	 * @param request Carries the camera-host path after the proxy prefix.
	 * @param reply The still, 400 for a path that is not a still path, 502 when the camera host fails.
	 */
	private async relayStill(request: FastifyRequest<StillRequest>, reply: FastifyReply): Promise<FastifyReply> {
		const path = `/${request.params["*"]}`;

		if (!STILL_PATH.test(path) || path.split("/").includes(PARENT_SEGMENT)) {
			return reply.code(HttpStatus.BadRequest).send({ error: `Not a camera still path: "${path}"` });
		}

		const still = await this.fetchStill(path);

		return reply.header("content-security-policy", STILL_POLICY).type(still.contentType).send(still.body);
	}

	/**
	 * Fetches a still through the engine, marking a failure as the camera host's fault (502).
	 * @param path Validated camera-host path.
	 * @throws {CameraHostError} If the engine could not fetch it.
	 */
	private async fetchStill(path: string): Promise<CameraStill> {
		try {
			return await this.source.fetchStill(path);
		} catch (error) {
			throw new CameraHostError(`Camera host did not return still "${path}"`, { cause: error });
		}
	}
}
