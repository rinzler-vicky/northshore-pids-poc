import type { ControlRoomSnapshot } from "@/control-room/ControlRoomSnapshot";

/** A camera still as fetched from the camera host, ready to be relayed to the browser unchanged. */
export interface CameraStill {
	/** MIME type the camera host declared, e.g. `image/svg+xml`. */
	contentType: string;
	body: Buffer;
}

/**
 * What the control-room server needs from the engine. The engine implements it; the server only
 * reads from it and forwards the operator's acknowledgements. Implementations must call every
 * subscribed listener after each change, synchronously or not, with the full current snapshot.
 */
export interface ControlRoomSource {
	/** The full current state, at any time (also before the first feed message). */
	snapshot(): ControlRoomSnapshot;

	/**
	 * Registers a listener called with the full snapshot after every change.
	 * @param listener Called once per change; must not throw.
	 * @returns A function that removes the listener; calling it twice is harmless.
	 */
	subscribe(listener: (snapshot: ControlRoomSnapshot) => void): () => void;

	/**
	 * Records that the operator acknowledged an incident; the next snapshot shows it as acknowledged.
	 * The server only calls this for an id present in the current snapshot.
	 * @param incidentId `incident_id` of an incident in the current snapshot.
	 */
	acknowledge(incidentId: string): void;

	/** The site plan as a GeoJSON FeatureCollection; the server validates it once at start-up. */
	siteGeoJson(): unknown;

	/**
	 * Fetches a camera still on behalf of the browser, which may not reach the camera host itself.
	 * @param path Camera-host path exactly as it appears in `IncidentView.stillUrl`, e.g. `/v1/stills/C4-1796494267.svg`.
	 * @throws {Error} If the camera host cannot be reached or does not have the still.
	 */
	fetchStill(path: string): Promise<CameraStill>;
}
