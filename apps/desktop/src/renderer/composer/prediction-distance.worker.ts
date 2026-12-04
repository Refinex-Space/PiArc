// Draft content never leaves this local calculation.
import { adoptionDistance } from './prediction-distance.js';
self.onmessage = (event: MessageEvent<{ accepted: string; sent: string }>) => {
  self.postMessage(adoptionDistance(event.data.accepted, event.data.sent));
};
