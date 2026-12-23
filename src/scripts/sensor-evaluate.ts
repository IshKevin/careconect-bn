import fs from 'fs';
import { closeConnection } from '../config/database';
import { evaluateDetector, loadSensorConfig, type LabelledSensorEvent } from '../services/sensor-alert.service';

// EM18: replays a labelled set of sensor events through the alert decision and reports the
// false-positive and missed-event rates. Use it to measure a detector before asking for approval
// (the approval record in isanomed-clinical must carry the measured figures).
//   npm run sensor:evaluate -- path/to/labelled-events.json
// The file is { "events": [{ "kind": "fall" | "no_response", "confidence": 0.9, "cancelledByPatient": false, "actual": true }, ...] }.

const main = async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Give the labelled events file: npm run sensor:evaluate -- events.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { events?: LabelledSensorEvent[]; synthetic?: boolean };
  if (!Array.isArray(doc.events) || !doc.events.length) throw new Error('The file has no events');
  const cfg = loadSensorConfig();
  if (!cfg) throw new Error('The sensor alert settings (SENSOR_ALERT_CONFIG) could not be loaded');
  const report = { config: `${cfg.id}@${cfg.version}`, configStatus: cfg.status, dataset: file, synthetic: doc.synthetic === true, ...evaluateDetector(doc.events, cfg) };
  console.log(JSON.stringify(report, null, 2));
};

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => void closeConnection().catch(() => undefined));
