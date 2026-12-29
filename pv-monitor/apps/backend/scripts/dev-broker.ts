// Local MQTT broker for development and tests when Docker / Mosquitto is not available.
import { createServer } from "node:net";
import Aedes from "aedes";
const port = Number(process.env.MQTT_PORT ?? 1883);
const aedes = new Aedes();
createServer(aedes.handle).listen(port, () => console.log(`dev MQTT broker (aedes) listening on :${port}`));
aedes.on("client", (c) => console.log("client connected:", c.id));
aedes.on("clientDisconnect", (c) => console.log("client disconnected:", c.id));
