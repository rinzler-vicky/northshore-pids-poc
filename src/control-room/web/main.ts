/** Browser entry point, bundled to `app.js` next to `index.html`. */
import { ControlRoomApp } from "@/control-room/web/ControlRoomApp";

await ControlRoomApp.start();
