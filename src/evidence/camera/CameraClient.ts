import { z } from "zod";
import type { CameraStill } from "@/control-room/ControlRoomSource";

/** How long a camera request may take before it is abandoned, in wall-clock milliseconds. */
const REQUEST_TIMEOUT_MS = 4_000;

/** HTTP status the camera API uses for "still moving" (camera API document, Rev 2). */
const STATUS_BUSY = 409;

/** HTTP status the camera API uses for "this camera cannot see that zone". */
const STATUS_NOT_COVERED = 422;

/** Body of a successful `look` (202). */
const lookSchema = z.looseObject({ eta_s: z.number() });

/** Body of a successful `detection` (200). */
const detectionSchema = z.looseObject({
	cam: z.string(),
	zone: z.string(),
	label: z.string(),
	confidence: z.number(),
	ts: z.string(),
	still_url: z.string().optional(),
});

/** How a request to point a camera ended. */
export enum LookOutcome {
	/** The camera is moving and will be ready after `etaSeconds`. */
	Moving = "moving",
	/** The camera is still moving to an earlier position. */
	Busy = "busy",
	/** The camera cannot see the zone. */
	NotCovered = "not_covered",
}

/** Result of pointing a camera. */
export interface LookResult {
	outcome: LookOutcome;
	/** Seconds until the camera is ready; only for `Moving`. */
	etaSeconds: number;
}

/** One reading from a camera's vision system. */
export interface CameraReading {
	camera: string;
	/** Zone the camera was pointing at when it took the reading. */
	zone: string;
	/** `person`, `animal`, `vehicle` or `none`. */
	label: string;
	/** Confidence in the label, 0 to 1. */
	confidence: number;
	/** Site time of the reading, epoch milliseconds. */
	at: number;
	/** Path of the still image on the sandbox host, when one was given. */
	stillPath: string | null;
}

/**
 * The camera API of the sandbox host: point a PTZ camera at a zone, read what it sees.
 * It only speaks HTTP and validates responses; deciding when to look is the camera desk's job.
 */
export class CameraClient {
	/**
	 * @param sandboxUrl Base address of the sandbox host, without a trailing slash.
	 */
	public constructor(private readonly sandboxUrl: string) {}

	/**
	 * Asks a camera to point at a zone.
	 * @param camera Camera id such as `C4`.
	 * @param zone Zone name such as `Z12`.
	 * @throws {Error} On a network failure or an unexpected response.
	 */
	public async look(camera: string, zone: string): Promise<LookResult> {
		const response = await fetch(`${this.sandboxUrl}/v1/cameras/${camera}/look`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ zone }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});

		if (response.status === STATUS_BUSY) {
			return { outcome: LookOutcome.Busy, etaSeconds: 0 };
		}

		if (response.status === STATUS_NOT_COVERED) {
			return { outcome: LookOutcome.NotCovered, etaSeconds: 0 };
		}

		if (!response.ok) {
			throw new Error(`Camera ${camera} look at ${zone} failed with HTTP ${response.status}`);
		}

		const body: unknown = await response.json();
		const look = lookSchema.parse(body);

		return { outcome: LookOutcome.Moving, etaSeconds: look.eta_s };
	}

	/**
	 * Reads what a camera sees now.
	 * @param camera Camera id such as `C4`.
	 * @returns The reading, or null while the camera is still moving.
	 * @throws {Error} On a network failure or an unexpected response.
	 */
	public async detection(camera: string): Promise<CameraReading | null> {
		const response = await fetch(`${this.sandboxUrl}/v1/cameras/${camera}/detection`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});

		if (response.status === STATUS_BUSY) {
			return null;
		}

		if (!response.ok) {
			throw new Error(`Camera ${camera} detection failed with HTTP ${response.status}`);
		}

		const body: unknown = await response.json();
		const detection = detectionSchema.parse(body);

		return {
			camera: detection.cam,
			zone: detection.zone,
			label: detection.label,
			confidence: detection.confidence,
			at: Date.parse(detection.ts),
			stillPath: detection.still_url ?? null,
		};
	}

	/**
	 * Fetches a camera still for the control-room view.
	 * @param path Path of the still on the sandbox host, as given in a reading.
	 * @throws {Error} On a network failure, a non-success response, or a response with no content type.
	 */
	public async still(path: string): Promise<CameraStill> {
		const response = await fetch(`${this.sandboxUrl}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

		if (!response.ok) {
			throw new Error(`Still ${path} failed with HTTP ${response.status}`);
		}

		const bytes = await response.arrayBuffer();
		const contentType = response.headers.get("content-type");

		if (contentType === null) {
			throw new Error(`Still ${path} came back without a content type`);
		}

		return { contentType, body: Buffer.from(bytes) };
	}
}
