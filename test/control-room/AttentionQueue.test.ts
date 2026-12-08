import { describe, expect, it } from "vitest";
import { AttentionQueue } from "@/control-room/web/AttentionQueue";
import { Cause, Classification } from "@/incidents/Classification";
import { incident } from "@test/fixtures/ControlRoomFixtures";

describe("AttentionQueue", () => {
	it("orders intrusion, then operator review, then sensor fault, newest first inside each", () => {
		const queue = new AttentionQueue([
			incident("fault-old", Classification.SensorFault, 30),
			incident("review-old", Classification.OperatorReview, 20),
			incident("intrusion-old", Classification.Intrusion, 15),
			incident("fault-new", Classification.SensorFault, 1),
			incident("review-new", Classification.OperatorReview, 2),
			incident("intrusion-new", Classification.Intrusion, 3),
		]);

		expect(queue.open.map((item) => item.incident_id)).toEqual([
			"intrusion-new",
			"intrusion-old",
			"review-new",
			"review-old",
			"fault-new",
			"fault-old",
		]);
	});

	it("keeps nuisance incidents out of the queue", () => {
		const queue = new AttentionQueue([
			incident("weather", Classification.Nuisance, 1),
			incident("intrusion", Classification.Intrusion, 5),
		]);

		expect(queue.open.map((item) => item.incident_id)).toEqual(["intrusion"]);
	});

	it("moves acknowledged incidents out of the open queue, keeping their order", () => {
		const queue = new AttentionQueue([
			incident("review", Classification.OperatorReview, 1, { acknowledged: true }),
			incident("intrusion", Classification.Intrusion, 5, { acknowledged: true }),
			incident("fault", Classification.SensorFault, 2),
		]);

		expect(queue.open.map((item) => item.incident_id)).toEqual(["fault"]);
		expect(queue.acknowledged.map((item) => item.incident_id)).toEqual(["intrusion", "review"]);
	});

	it("breaks ties on the opening instant by incident id, so the order is stable", () => {
		const queue = new AttentionQueue([
			incident("inc-b", Classification.Intrusion, 4),
			incident("inc-a", Classification.Intrusion, 4),
		]);

		expect(queue.open.map((item) => item.incident_id)).toEqual(["inc-a", "inc-b"]);
	});

	it("groups what was not raised by cause, largest group first, newest first inside", () => {
		const queue = new AttentionQueue([
			incident("patrol", Classification.Nuisance, 9, { cause: Cause.Patrol }),
			incident("weather-old", Classification.Nuisance, 8, { cause: Cause.Weather }),
			incident("weather-new", Classification.Nuisance, 1, { cause: Cause.Weather }),
			incident("intrusion", Classification.Intrusion, 2),
		]);

		expect(queue.notRaised.map((group) => [group.cause, group.incidents.map((item) => item.incident_id)])).toEqual([
			[Cause.Weather, ["weather-new", "weather-old"]],
			[Cause.Patrol, ["patrol"]],
		]);
	});
});
