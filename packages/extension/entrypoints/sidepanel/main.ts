import { mountConsolePanel } from '../../src/ui/panel-app.js';

const root = document.getElementById('app');
if (root) {
  void mountConsolePanel(root, 'sidepanel');
}
