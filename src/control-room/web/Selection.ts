import type { ControlRoomSnapshot, IncidentView } from "@/control-room/ControlRoomSnapshot";

/**
 * What the operator has selected: an incident, a zone, or both (a zone whose state an incident
 * explains). Shared by the map, the queue and the detail panel so a click in one shows in all.
 */
export class Selection {
	/** Selected incident id, or null. */
	public incidentId: string | null = null;

	/** Selected zone name, or null when the selection came from the queue. */
	public zone: string | null = null;

	/**
	 * Selects an incident from the queue or the not-raised list.
	 * @param incidentId The incident's id.
	 */
	public chooseIncident(incidentId: string): void {
		this.incidentId = incidentId;
		this.zone = null;
	}

	/**
	 * Selects a zone on the map, together with the incident that explains its state, if any.
	 * @param zone Zone name.
	 * @param incidentId Incident behind the zone's state, or null.
	 */
	public chooseZone(zone: string, incidentId: string | null): void {
		this.zone = zone;
		this.incidentId = incidentId;
	}

	/**
	 * The selected incident in this snapshot; drops the selection if the incident has left the snapshot.
	 * @param snapshot Latest snapshot.
	 */
	public incident(snapshot: ControlRoomSnapshot): IncidentView | null {
		if (this.incidentId === null) {
			return null;
		}

		const incident = snapshot.incidents.find((candidate) => candidate.incident_id === this.incidentId);

		if (incident === undefined) {
			this.incidentId = null;

			return null;
		}

		return incident;
	}

	/**
	 * Zones to highlight on the map: the selected zone and every zone of the selected incident.
	 * @param snapshot Latest snapshot.
	 */
	public zones(snapshot: ControlRoomSnapshot): Set<string> {
		const zones = new Set(this.incident(snapshot)?.zones ?? []);

		if (this.zone !== null) {
			zones.add(this.zone);
		}

		return zones;
	}
}
