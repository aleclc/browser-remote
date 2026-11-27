import { defineContentScript } from 'wxt/sandbox';
import {
  handleContentRequest,
  installFrameOffsetBridge,
  type ContentScriptRequest,
} from '../src/core/content-handler.js';
import { chromeApi } from '../src/core/ext-api.js';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_start',
  main() {
    const win = window as Window & { __bremContentInstalled?: boolean };
    if (win.__bremContentInstalled) return;
    win.__bremContentInstalled = true;

    installFrameOffsetBridge(window);

    chromeApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        return false;
      }
      if (!msg.type.startsWith('brem:')) {
        return false;
      }

      void handleContentRequest(document, msg as ContentScriptRequest)
        .then((res) => sendResponse(res))
        .catch((err) => {
          // Propagate error cleanly to Background
          sendResponse({
            __bremError: err instanceof Error ? err.message : String(err),
          });
        });

      return true;
    });
  },
});
