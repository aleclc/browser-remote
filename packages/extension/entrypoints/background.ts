import { defineBackground } from 'wxt/sandbox';
import { ExtensionBackgroundCoordinator } from '../src/core/coordinator.js';

export default defineBackground(() => {
  const coordinator = new ExtensionBackgroundCoordinator();
  void coordinator.init();
});
