// The page Google comes back to. It hands the answer to the TenzPOS window, on this address only, and closes itself.
import { CHANNEL, readAnswer } from './googleAnswer';

const answer = readAnswer(window.location.hash);
// Nothing of the pass stays in the address bar or the history.
window.history.replaceState(null, '', window.location.pathname);
if (answer) {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(answer);
  setTimeout(() => {
    channel.close();
    window.close();
  }, 200);
}
