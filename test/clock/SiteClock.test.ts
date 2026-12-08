import { describe, expect, it } from "vitest";
import { SiteClock } from "@/clock/SiteClock";
import { night } from "@test/fixtures/FeedFixtures";

describe("SiteClock", () => {
	it("has no time before the first message", () => {
		expect(new SiteClock().now).toBeNull();
	});

	it("never runs backwards", () => {
		const clock = new SiteClock();
		clock.advance(night(10));
		clock.advance(night(5));

		expect(clock.now).toBe(night(10));
	});

	it("fires timers in order of their instant, not of their registration", () => {
		const clock = new SiteClock();
		const fired: string[] = [];
		clock.advance(night(0));
		clock.at(night(30), () => fired.push("thirty"));
		clock.at(night(10), () => fired.push("ten"));
		clock.at(night(20), () => fired.push("twenty"));
		clock.advance(night(25));

		expect(fired).toEqual(["ten", "twenty"]);

		clock.advance(night(30));

		expect(fired).toEqual(["ten", "twenty", "thirty"]);
	});

	it("fires timers for the same instant in registration order", () => {
		const clock = new SiteClock();
		const fired: number[] = [];
		clock.at(night(5), () => fired.push(1));
		clock.at(night(5), () => fired.push(2));
		clock.at(night(5), () => fired.push(3));
		clock.advance(night(5));

		expect(fired).toEqual([1, 2, 3]);
	});

	it("does not fire a timer before its instant", () => {
		const clock = new SiteClock();
		let fired = false;
		clock.at(night(5), () => {
			fired = true;
		});
		clock.advance(night(4));

		expect(fired).toBe(false);
	});

	it("does not fire a cancelled timer", () => {
		const clock = new SiteClock();
		const fired: string[] = [];
		const cancel = clock.at(night(5), () => fired.push("cancelled"));
		clock.at(night(6), () => fired.push("kept"));
		cancel();
		clock.advance(night(10));

		expect(fired).toEqual(["kept"]);
	});

	it("lets a timer cancel a later one and schedule another that is already due", () => {
		const clock = new SiteClock();
		const fired: string[] = [];
		const cancelLater = clock.at(night(8), () => fired.push("later"));
		clock.at(night(5), () => {
			fired.push("first");
			cancelLater();
			clock.at(night(6), () => fired.push("chained"));
		});
		clock.advance(night(10));

		expect(fired).toEqual(["first", "chained"]);
	});

	it("fires each timer once", () => {
		const clock = new SiteClock();
		let count = 0;
		clock.at(night(1), () => {
			count += 1;
		});
		clock.advance(night(1));
		clock.advance(night(2));
		clock.advance(night(3));

		expect(count).toBe(1);
	});
});
