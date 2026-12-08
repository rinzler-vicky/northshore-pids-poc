/**
 * The HTTP surface shared by the control-room server and the browser client: one place for every
 * path and event name, so the two can never disagree. Free of Node imports so the browser bundle can use it.
 */

/** Fixed paths of the control-room server. */
export enum ApiPath {
	/** Liveness probe for the container. */
	Health = "/healthz",
	/** The validated site plan (`SitePlan`). */
	Site = "/api/site",
	/** The current `ControlRoomSnapshot`. */
	Snapshot = "/api/snapshot",
	/** SSE stream of snapshots: one on connect, then one per change, throttled. */
	Events = "/api/events",
	/** Route pattern of the acknowledge action (POST); build concrete paths with {@link acknowledgePath}. */
	AcknowledgeRoute = "/api/incidents/:id/ack",
	/** Prefix of the camera-still proxy; the camera-host path follows it. */
	Stills = "/api/stills",
}

/** SSE event name every snapshot is sent under. */
export const SNAPSHOT_EVENT = "snapshot";

/**
 * Path that acknowledges one incident (POST).
 * @param incidentId The incident's `incident_id`.
 */
export function acknowledgePath(incidentId: string): string {
	return ApiPath.AcknowledgeRoute.replace(":id", encodeURIComponent(incidentId));
}

/**
 * Proxy path for a still, or null when the still is not a camera-host path the proxy can relay.
 * @param stillUrl `IncidentView.stillUrl`, a camera-host path such as `/v1/stills/C4-1796494267.svg`.
 */
export function stillPath(stillUrl: string): string | null {
	return stillUrl.startsWith("/") ? `${ApiPath.Stills}${stillUrl}` : null;
}
