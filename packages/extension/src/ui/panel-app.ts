import { chromeApi } from '../core/ext-api.js';
import type { PanelUiState } from '../core/coordinator.js';

async function sendUiAction(
  type: string,
  payload: Record<string, unknown> = {},
): Promise<PanelUiState | null> {
  const res = (await chromeApi.runtime.sendMessage({ type, ...payload })) as {
    ok: boolean;
    state?: PanelUiState;
  };
  return res?.state ?? null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isManifestMissingDebuggerPermission(): boolean {
  try {
    if (typeof chromeApi?.runtime?.getManifest !== 'function') return false;
    const manifest = chromeApi.runtime.getManifest();
    if (!manifest || !Array.isArray(manifest.permissions)) return false;
    return !manifest.permissions.includes('debugger');
  } catch {
    return false;
  }
}

export async function mountConsolePanel(root: HTMLElement, mode: 'popup' | 'sidepanel'): Promise<void> {
  let popupWindowId: number | null = null;
  const resolvePopupWindowId = async (): Promise<number | null> => {
    if (typeof chromeApi.windows?.getCurrent === 'function') {
      try {
        const win = await chromeApi.windows.getCurrent();
        if (win?.id != null) {
          popupWindowId = win.id;
          return win.id;
        }
      } catch {
        // Fallback to tabs.query
      }
    }
    if (typeof chromeApi.tabs?.query === 'function') {
      try {
        const tabs = await chromeApi.tabs.query({ active: true, currentWindow: true });
        if (tabs[0]?.windowId != null) {
          popupWindowId = tabs[0].windowId;
          return tabs[0].windowId;
        }
      } catch {
        // Ignore
      }
    }
    return null;
  };

  const [initialState] = await Promise.all([
    sendUiAction('ui:get_state'),
    mode === 'popup' ? resolvePopupWindowId() : Promise.resolve(null),
  ]);
  let currentState = initialState;
  let lastRenderedSeq = currentState?.stateSeq ?? 0;
  let labelDraft: string | null = null;
  let domainDraft = '';
  let pointerPressed = false;
  let deferredRender = false;
  let pointerSafetyTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPointerPress = () => {
    if (!pointerPressed) return;
    pointerPressed = false;
    if (pointerSafetyTimer) {
      clearTimeout(pointerSafetyTimer);
      pointerSafetyTimer = null;
    }
    if (deferredRender) {
      deferredRender = false;
      setTimeout(() => {
        if (root.isConnected !== false) render();
      }, 0);
    }
  };

  root.addEventListener('pointerdown', () => {
    pointerPressed = true;
    if (pointerSafetyTimer) clearTimeout(pointerSafetyTimer);
    pointerSafetyTimer = setTimeout(clearPointerPress, 600);
  });
  const ownerWin = root.ownerDocument?.defaultView;
  ownerWin?.addEventListener?.('pointerup', clearPointerPress);
  ownerWin?.addEventListener?.('pointercancel', clearPointerPress);

  const applyActionState = (nextState: PanelUiState | null) => {
    currentState = nextState;
    if (nextState?.stateSeq != null && nextState.stateSeq > lastRenderedSeq) {
      lastRenderedSeq = nextState.stateSeq;
    }
    deferredRender = false;
    render();
  };

  const render = () => {
    if (!currentState) {
      root.innerHTML = `<div class="card">Connecting to BrowserRemote background worker…</div>`;
      return;
    }

    // Preserve active input focus & cursor selection during live telemetry state pushes
    const doc = root.ownerDocument;
    const activeEl = doc?.activeElement as HTMLInputElement | null;
    const focusedInputId =
      activeEl && root.contains(activeEl) && (activeEl.id === 'inp-label' || activeEl.id === 'inp-domain')
        ? activeEl.id
        : null;
    const selStart = focusedInputId ? activeEl?.selectionStart ?? null : null;
    const selEnd = focusedInputId ? activeEl?.selectionEnd ?? null : null;

    const s = currentState;
    const effectiveLabelValue = labelDraft ?? s.settings.label;
    const statusDot = !s.connected ? 'err' : s.authorized ? 'ok' : 'warn';
    const statusLabel = !s.connected
      ? 'Hub Offline'
      : s.authorized
        ? 'Paired & Ready'
        : s.pairRequested
          ? 'Pair Requested!'
          : 'Pending Pair';

    const showSidePanelBtn = mode === 'popup' && Boolean(chromeApi.sidePanel?.open);

    const manifestNeedsReload = isManifestMissingDebuggerPermission();
    const debuggerGranted =
      s.debuggerPermissionGranted !== undefined
        ? s.debuggerPermissionGranted
        : s.cdpAvailable || (Boolean(chromeApi?.debugger) && !manifestNeedsReload);
    const wantL2Enabled = s.settings.enableL2Cdp !== false;
    const cdpBtnLabel = s.cdpAvailable
      ? 'Enabled ✓'
      : !wantL2Enabled
        ? 'Disabled'
        : manifestNeedsReload
          ? 'Reload & Enable'
          : 'Enable';
    const cdpBtnTitle = s.cdpAvailable
      ? 'On-demand L2 CDP is enabled (never attaches during normal L1 actions). Click to disable.'
      : !wantL2Enabled
        ? 'L2 CDP is disabled (strict L1-only mode). Click to enable.'
        : manifestNeedsReload
          ? 'Manifest updated on disk — click to reload BrowserRemote and activate L2 CDP.'
          : 'Chrome "debugger" permission is inactive. Click Reload (↻) in chrome://extensions, or click here to switch to Disabled.';
    const cdpHintText =
      !s.cdpAvailable && wantL2Enabled && !debuggerGranted
        ? manifestNeedsReload
          ? 'Extension update pending — click "Reload & Enable" (or Reload ↻ in chrome://extensions) to activate L2 CDP.'
          : 'Chrome "debugger" permission is inactive. Click Reload (↻) on BrowserRemote in chrome://extensions.'
        : null;

    root.innerHTML = `
      <div class="header">
        <div class="brand">
          <span>⚡ BrowserRemote</span>
          ${
            showSidePanelBtn
              ? `<button id="btn-open-sidepanel" class="secondary" title="Open persistent Side Panel" style="padding:2px 6px;font-size:11px;">Side Panel</button>`
              : ''
          }
        </div>
        <div class="status-pill">
          <span class="dot ${statusDot}"></span>
          <span>${statusLabel}</span>
        </div>
      </div>

      <button id="btn-kill-switch" class="kill-btn">
        ⏹ EMERGENCY STOP ALL (${s.activeCommandsCount} active)
      </button>

      ${
        s.connected && !s.authorized
          ? `
        <div class="card pair-banner">
          <div class="card-title">${s.pairRequested ? '🔔 Pairing Requested by Local Client' : 'One-Click Persistent Pairing'}</div>
          <p style="font-size:12px;margin-bottom:8px;">
            Hub <code>${escapeHtml(s.hubId ?? 'local')}</code> detected on <code>127.0.0.1:${s.settings.hubPort}</code>.
            Approve once to permanently trust this machine.
          </p>
          <button id="btn-pair-approve" style="width:100%;">✓ Approve & Pair Profile</button>
        </div>
      `
          : !s.connected
            ? `
        <div class="card">
          <div class="card-title">Hub Connection</div>
          <p class="mono" style="margin-bottom:8px;">Waiting for Hub on ws://${escapeHtml(s.settings.hubHost)}:${s.settings.hubPort} (auto-starts on first \`brem\` or MCP call).</p>
          <button id="btn-reconnect" class="secondary" style="width:100%;">Retry Connection Now</button>
        </div>
      `
            : ''
      }

      <div class="card">
        <div class="card-title">
          <span>Profile Routing Identity</span>
          <span class="mono">${escapeHtml(s.settings.profileId)}</span>
        </div>
        <div class="row">
          <input id="inp-label" type="text" value="${escapeHtml(effectiveLabelValue)}" placeholder="Alias (e.g. work, Profile_work)" />
          <button id="btn-save-label">Save</button>
          <button id="btn-copy-id" class="secondary" title="Copy Profile ID">Copy</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Engine & Workspace Controls</div>
        <div class="toggle-row">
          <span>Auto-mute background AI tabs</span>
          <input id="chk-mute" type="checkbox" ${s.settings.autoMuteBackground ? 'checked' : ''} />
        </div>
        <div class="toggle-row">
          <span>Orange AI Tab Group indicator</span>
          <input id="chk-group" type="checkbox" ${s.settings.enableTabGrouping ? 'checked' : ''} />
        </div>
        <div class="toggle-row" style="margin-top:4px;">
          <span>Optional L2 CDP (isTrusted / bg shot)</span>
          <button
            id="btn-toggle-cdp"
            class="secondary${s.cdpAvailable ? ' active-ok' : ''}"
            aria-pressed="${s.cdpAvailable ? 'true' : 'false'}"
            title="${escapeHtml(cdpBtnTitle)}"
            style="padding:2px 8px;font-size:11px;"
          >
            ${escapeHtml(cdpBtnLabel)}
          </button>
        </div>
        ${
          cdpHintText
            ? `<div id="cdp-permission-hint" class="mono" style="color:var(--warn);margin-top:2px;">${escapeHtml(cdpHintText)}</div>`
            : ''
        }
        ${
          s.authorized
            ? `
          <div class="toggle-row" style="margin-top:4px;">
            <span class="mono">Hub Trust (${escapeHtml(s.hubId ?? '')})</span>
            <button id="btn-pair-revoke" class="secondary" style="padding:2px 8px;font-size:11px;">Unpair</button>
          </div>
        `
            : ''
        }
      </div>

      <div class="card">
        <div class="card-title">Sensitive Domain Blocklist</div>
        <div class="row">
          <input id="inp-domain" type="text" value="${escapeHtml(domainDraft)}" placeholder="e.g. *.mybank.com" />
          <button id="btn-add-domain" class="secondary">Add</button>
        </div>
        <div class="tags">
          ${s.settings.blocklist
            .map(
              (d, idx) => `
            <span class="tag">
              ${escapeHtml(d)}
              <button data-remove-idx="${idx}" title="Remove">×</button>
            </span>
          `,
            )
            .join('')}
        </div>
      </div>

      <div class="card" style="margin-bottom:0;">
        <div class="card-title">
          <span>Live Action Log (${s.logs.length})</span>
          <button id="btn-clear-logs" class="secondary" style="padding:1px 6px;font-size:10px;">Clear</button>
        </div>
        <div class="log-list">
          ${
            s.logs.length === 0
              ? `<div class="mono">No actions executed yet.</div>`
              : s.logs
                  .slice(0, 25)
                  .map(
                    (l) => `
                <div class="log-item ${l.ok ? 'ok' : 'err'}" title="${escapeHtml(l.error ?? l.detail)}">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px;">
                    ${escapeHtml(l.detail)}
                  </span>
                  <span style="display:inline-flex;align-items:center;gap:4px;">
                    ${l.engine ? `<span class="badge ${l.engine}">${l.engine}</span>` : ''}
                    <span class="mono">${l.elapsedMs}ms</span>
                  </span>
                </div>
              `,
                  )
                  .join('')
          }
        </div>
      </div>
    `;

    bindEvents();

    if (focusedInputId) {
      const restored = root.querySelector(`#${focusedInputId}`) as HTMLInputElement | null;
      if (restored) {
        restored.focus();
        if (selStart != null && selEnd != null) {
          try {
            restored.setSelectionRange(selStart, selEnd);
          } catch {
            // Ignore selection range errors
          }
        }
      }
    }
  };

  const bindEvents = () => {
    root.querySelector('#btn-kill-switch')?.addEventListener('click', async () => {
      applyActionState(await sendUiAction('ui:kill_switch'));
    });

    root.querySelector('#btn-pair-approve')?.addEventListener('click', async () => {
      applyActionState(await sendUiAction('ui:pair_approve'));
    });

    root.querySelector('#btn-pair-revoke')?.addEventListener('click', async () => {
      applyActionState(await sendUiAction('ui:pair_revoke'));
    });

    root.querySelector('#btn-reconnect')?.addEventListener('click', async () => {
      applyActionState(await sendUiAction('ui:reconnect'));
    });

    const labelInp = root.querySelector('#inp-label') as HTMLInputElement | null;
    labelInp?.addEventListener('input', () => {
      labelDraft = labelInp.value;
    });
    const saveLabel = async () => {
      const val = labelInp?.value.trim();
      if (!val || !currentState) return;
      labelDraft = null;
      applyActionState(
        await sendUiAction('ui:update_settings', {
          patch: { label: val },
        }),
      );
    };
    root.querySelector('#btn-save-label')?.addEventListener('click', () => void saveLabel());
    labelInp?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void saveLabel();
      }
    });

    root.querySelector('#btn-copy-id')?.addEventListener('click', () => {
      if (!currentState) return;
      void navigator.clipboard?.writeText(currentState.settings.profileId);
    });

    root.querySelector('#chk-mute')?.addEventListener('change', async (ev) => {
      const checked = (ev.target as HTMLInputElement).checked;
      applyActionState(
        await sendUiAction('ui:update_settings', {
          patch: { autoMuteBackground: checked },
        }),
      );
    });

    root.querySelector('#chk-group')?.addEventListener('change', async (ev) => {
      const checked = (ev.target as HTMLInputElement).checked;
      applyActionState(
        await sendUiAction('ui:update_settings', {
          patch: { enableTabGrouping: checked },
        }),
      );
    });

    const cdpBtn = root.querySelector('#btn-toggle-cdp') as HTMLButtonElement | null;
    cdpBtn?.addEventListener('click', async () => {
      if (!currentState || cdpBtn.disabled) return;
      cdpBtn.disabled = true;

      if (currentState.cdpAvailable) {
        applyActionState(
          await sendUiAction('ui:update_settings', {
            patch: { enableL2Cdp: false },
          }),
        );
        return;
      }

      const manifestStale = isManifestMissingDebuggerPermission();
      if (manifestStale && typeof chromeApi?.runtime?.reload === 'function') {
        await sendUiAction('ui:update_settings', {
          patch: { enableL2Cdp: true },
        }).catch(() => null);
        chromeApi.runtime.reload();
        return;
      }

      const curDebuggerGranted =
        currentState.debuggerPermissionGranted !== undefined
          ? currentState.debuggerPermissionGranted
          : Boolean(chromeApi?.debugger) && !manifestStale;
      const curWantL2 = currentState.settings.enableL2Cdp !== false;
      const nextEnable = !curWantL2 || curDebuggerGranted;

      applyActionState(
        await sendUiAction('ui:update_settings', {
          patch: { enableL2Cdp: nextEnable },
        }),
      );
    });

    const domainInp = root.querySelector('#inp-domain') as HTMLInputElement | null;
    domainInp?.addEventListener('input', () => {
      domainDraft = domainInp.value;
    });
    const addDomain = async () => {
      const domain = domainInp?.value.trim();
      if (!domain || !currentState) return;
      domainDraft = '';
      const nextList = Array.from(new Set([...currentState.settings.blocklist, domain]));
      applyActionState(
        await sendUiAction('ui:update_settings', {
          patch: { blocklist: nextList },
        }),
      );
    };
    root.querySelector('#btn-add-domain')?.addEventListener('click', () => void addDomain());
    domainInp?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void addDomain();
      }
    });

    root.querySelectorAll('[data-remove-idx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!currentState) return;
        const idx = Number.parseInt(btn.getAttribute('data-remove-idx') || '-1', 10);
        if (idx < 0) return;
        const nextList = currentState.settings.blocklist.filter((_, i) => i !== idx);
        applyActionState(
          await sendUiAction('ui:update_settings', {
            patch: { blocklist: nextList },
          }),
        );
      });
    });

    root.querySelector('#btn-clear-logs')?.addEventListener('click', async () => {
      applyActionState(await sendUiAction('ui:clear_logs'));
    });

    root.querySelector('#btn-open-sidepanel')?.addEventListener('click', () => {
      if (!chromeApi.sidePanel?.open) return;
      if (popupWindowId != null) {
        // Invoke chrome.sidePanel.open synchronously inside click handler to preserve Chrome MV3 user gesture
        void Promise.resolve(chromeApi.sidePanel.open({ windowId: popupWindowId }))
          .then(() => {
            window.close();
          })
          .catch(() => {
            // Ignore
          });
        return;
      }
      void resolvePopupWindowId()
        .then((winId) => {
          if (winId != null && chromeApi.sidePanel?.open) {
            return Promise.resolve(chromeApi.sidePanel.open({ windowId: winId })).then(() => {
              window.close();
            });
          }
        })
        .catch(() => {
          // Ignore
        });
    });
  };

  chromeApi.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'ui:state_pushed' && msg.state) {
      const incoming = msg.state as PanelUiState;
      if (incoming.stateSeq != null && incoming.stateSeq <= lastRenderedSeq) {
        return;
      }
      currentState = incoming;
      if (incoming.stateSeq != null) {
        lastRenderedSeq = incoming.stateSeq;
      }
      if (pointerPressed) {
        deferredRender = true;
        return;
      }
      render();
    }
  });

  render();
}
