import { z } from "zod";

/** Shape of the environment variables the brief's appendix says the image must read. */
const environmentSchema = z.object({
	SANDBOX_URL: z.url(),
	INCIDENT_SINK_URL: z.url(),
	PORT: z.coerce.number().int().min(1).max(65535),
});

/**
 * Runtime settings, read once from the environment at start-up and trusted afterwards.
 * The evaluator sets all three to its own values, so nothing else may hold an address.
 */
export class Settings {
	/**
	 * @param sandboxUrl Base address of the sandbox host, without a trailing slash.
	 * @param incidentSinkUrl Where incidents are POSTed.
	 * @param port Port the control-room view listens on.
	 */
	private constructor(
		public readonly sandboxUrl: string,
		public readonly incidentSinkUrl: string,
		public readonly port: number,
	) {}

	/**
	 * Validates and reads the settings.
	 * @param environment Usually `process.env`.
	 * @throws {Error} If a variable is missing or malformed, naming it.
	 */
	public static fromEnvironment(environment: Record<string, string | undefined>): Settings {
		const parsed = environmentSchema.safeParse(environment);

		if (!parsed.success) {
			throw new Error(`Invalid environment: ${z.prettifyError(parsed.error)}`);
		}

		const sandboxUrl = parsed.data.SANDBOX_URL.replace(/\/+$/u, "");

		return new Settings(sandboxUrl, parsed.data.INCIDENT_SINK_URL, parsed.data.PORT);
	}

	/**
	 * Builds a WebSocket address under the sandbox host.
	 * @param path Path and query beginning with `/`, e.g. `/v1/stream`.
	 */
	public webSocketUrl(path: string): string {
		const base = this.sandboxUrl.replace(/^http/u, "ws");

		return `${base}${path}`;
	}
}
