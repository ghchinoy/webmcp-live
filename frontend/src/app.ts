/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  type TemplateResult,
} from 'lit';
import { customElement, state } from 'lit/decorators.js';
import './theme.css';
import './board-thumbs';
import { Mic, Player } from './audio';
import { type Asset, Board, isAnimation, RemovedEvent } from './board';
import { extFor, FILTERS } from './image-ops';
import { FfmpegRunner } from './ffmpeg';
import {
  ApiKeyStore,
  maskApiKey,
  type ServerConfig,
  TAB_SESSION_ID,
  withApiKeyHeader,
} from './key-store';
import { type AudioIO, LiveClient, type ToolChangePolicy } from './live-client';
import { decodeImageSizes } from './media';
import { ToolCallEvent, ToolHost, ToolLifecycleEvent } from './registry';
import { nearestAspect, TOOLS } from './tools';

/**
 * Technical LTR token pattern (Luminous 0.19 BiDi prose isolation):
 * URLs, CLI flags, snake_case tool/asset identifiers (e.g. generate_image, a1),
 * and dotted paths (e.g. document.modelContext).
 */
const TECH_TOKEN_RE =
  /(https?:\/\/\S+|(?:^|(?<=\s))--?[a-zA-Z0-9][\w-]*|\b[a-zA-Z_][a-zA-Z0-9_]*(?:[._/][a-zA-Z0-9_]+)+\b|\b(?:img|vid|anim|a)_?\d+\b)/g;

/**
 * Wraps technical LTR tokens in `<bdi dir="ltr">` so mixed-direction (RTL/LTR)
 * transcript turns keep tool names, asset IDs, and API paths intact.
 */
export function renderProseWithBdi(
  text: string,
): (string | TemplateResult)[] | string {
  TECH_TOKEN_RE.lastIndex = 0;
  if (!TECH_TOKEN_RE.test(text)) return text;
  TECH_TOKEN_RE.lastIndex = 0;
  const parts: (string | TemplateResult)[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = TECH_TOKEN_RE.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(html`<bdi dir="ltr">${m[0]}</bdi>`);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderSpinner() {
  return html`<svg class="spinner" viewBox="0 0 24 24" aria-hidden="true">
    <circle
      cx="12"
      cy="12"
      r="9"
      fill="none"
      stroke="currentColor"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-dasharray="42 20"
    />
  </svg>`;
}

function renderChevron() {
  return html`<svg class="chevron" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M6 9l6 6 6-6"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>`;
}

export const TOOL_GROUPS: Record<string, string[]> = {
  Board: [
    'list_assets',
    'describe_board',
    'select_asset',
    'upload_image',
    'delete_asset',
    'clear_board',
  ],
  'Image model': ['generate_image', 'edit_image'],
  'ffmpeg edits': [
    'crop_image',
    'resize_image',
    'rotate_flip_image',
    'adjust_image',
    'filter_image',
    'add_text',
    'combine_images',
    'make_animation',
    'convert_image',
  ],
};

const SAMPLE_TOOL_ARGS: Record<string, string> = {
  list_assets: '{}',
  describe_board: '{}',
  select_asset: '{"asset_id": "a1"}',
  upload_image: '{"prompt": "Choose a reference image"}',
  delete_asset: '{"asset_id": "a1"}',
  clear_board: '{}',
  generate_image: '{"prompt": "a watercolor fox in a snowy forest"}',
  edit_image: '{"instruction": "turn the sky into golden hour"}',
  crop_image: '{"aspect_ratio": "1:1"}',
  resize_image: '{"scale": 0.5}',
  rotate_flip_image: '{"rotate": 90}',
  adjust_image: '{"brightness": 0.1, "contrast": 1.2, "saturation": 1.3}',
  filter_image: '{"filter": "sepia"}',
  add_text: '{"text": "Harbor Nights", "position": "bottom", "size": "medium"}',
  combine_images: '{"asset_ids": ["a1", "a2"], "layout": "horizontal"}',
  make_animation:
    '{"asset_ids": ["a1", "a2"], "format": "gif", "seconds_per_frame": 0.5}',
  convert_image: '{"format": "webp", "quality": 85}',
};

function isSafeHttpUri(uri: string): boolean {
  return /^https?:\/\//i.test(uri.trim());
}

function groundingTooltip(a: Asset): string {
  const parts: string[] = [];
  if (a.grounding?.web_queries?.length) {
    parts.push(`Web: ${a.grounding.web_queries.join(', ')}`);
  }
  if (a.grounding?.image_queries?.length) {
    parts.push(`Image: ${a.grounding.image_queries.join(', ')}`);
  }
  return parts.length
    ? `Search-grounded (${parts.join(' · ')})`
    : 'Grounded with Google Web & Image Search';
}

function sourceLabel(title: string | undefined, uri: string): string {
  if (title?.trim()) return title.trim();
  try {
    return new URL(uri).hostname.replace(/^www\./, '');
  } catch {
    return uri;
  }
}

/** Draws a crisp local 960×720 Harbor Dusk sample poster on OffscreenCanvas (zero network). */
async function renderSamplePosterBlob(): Promise<{
  blob: Blob;
  width: number;
  height: number;
}> {
  const width = 960;
  const height = 720;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;

  // Dusk sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, height * 0.68);
  sky.addColorStop(0, '#131d3a');
  sky.addColorStop(0.5, '#3a3466');
  sky.addColorStop(0.82, '#c8645c');
  sky.addColorStop(1, '#f4b572');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  // Stars
  ctx.fillStyle = 'rgba(255, 250, 235, 0.85)';
  const stars = [
    [95, 78, 2],
    [180, 120, 1.5],
    [255, 62, 2.2],
    [390, 95, 1.6],
    [510, 58, 2],
    [680, 110, 1.5],
    [760, 70, 2.2],
    [855, 130, 1.8],
    [310, 155, 1.3],
    [620, 165, 1.4],
  ];
  for (const [x, y, r] of stars) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Warm crescent moon glow
  const moonGlow = ctx.createRadialGradient(220, 190, 12, 220, 190, 110);
  moonGlow.addColorStop(0, 'rgba(255, 238, 195, 0.95)');
  moonGlow.addColorStop(0.35, 'rgba(255, 210, 145, 0.35)');
  moonGlow.addColorStop(1, 'rgba(255, 210, 145, 0)');
  ctx.fillStyle = moonGlow;
  ctx.beginPath();
  ctx.arc(220, 190, 110, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff5d8';
  ctx.beginPath();
  ctx.arc(220, 190, 32, 0, Math.PI * 2);
  ctx.fill();

  // Sea
  const seaY = Math.round(height * 0.66);
  const sea = ctx.createLinearGradient(0, seaY, 0, height);
  sea.addColorStop(0, '#2a3759');
  sea.addColorStop(0.45, '#182441');
  sea.addColorStop(1, '#0d1426');
  ctx.fillStyle = sea;
  ctx.fillRect(0, seaY, width, height - seaY);

  // Shimmering horizon reflections
  ctx.fillStyle = 'rgba(246, 189, 122, 0.42)';
  for (let i = 0; i < 9; i++) {
    const ry = seaY + 14 + i * 22;
    const rw = Math.max(24, 150 - i * 14);
    ctx.fillRect(220 - rw / 2 + (i % 2 === 0 ? -8 : 10), ry, rw, 5);
  }

  // Lighthouse light beam
  const beam = ctx.createLinearGradient(675, 240, 140, 165);
  beam.addColorStop(0, 'rgba(255, 243, 186, 0.72)');
  beam.addColorStop(1, 'rgba(255, 243, 186, 0)');
  ctx.fillStyle = beam;
  ctx.beginPath();
  ctx.moveTo(675, 232);
  ctx.lineTo(130, 130);
  ctx.lineTo(130, 255);
  ctx.lineTo(675, 252);
  ctx.closePath();
  ctx.fill();

  // Rocky promontory
  ctx.fillStyle = '#141a2b';
  ctx.beginPath();
  ctx.moveTo(520, seaY + 35);
  ctx.quadraticCurveTo(610, seaY - 58, 725, seaY - 46);
  ctx.lineTo(width, seaY - 12);
  ctx.lineTo(width, height);
  ctx.lineTo(480, height);
  ctx.closePath();
  ctx.fill();

  // Lighthouse tower
  ctx.fillStyle = '#f3eee7';
  ctx.beginPath();
  ctx.moveTo(656, 258);
  ctx.lineTo(694, 258);
  ctx.lineTo(712, seaY - 40);
  ctx.lineTo(638, seaY - 40);
  ctx.closePath();
  ctx.fill();

  // Crimson lighthouse stripes
  ctx.fillStyle = '#c44536';
  ctx.fillRect(653, 298, 44, 34);
  ctx.fillRect(646, 366, 58, 38);

  // Lantern room & dome
  ctx.fillStyle = '#1d2438';
  ctx.fillRect(652, 224, 46, 34);
  ctx.fillStyle = '#fff0a8';
  ctx.fillRect(659, 230, 32, 22);
  ctx.fillStyle = '#c44536';
  ctx.beginPath();
  ctx.moveTo(646, 224);
  ctx.lineTo(675, 198);
  ctx.lineTo(704, 224);
  ctx.closePath();
  ctx.fill();

  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { blob, width, height };
}

const SETTINGS_KEY = 'webmcp-live.settings';

function viewFor(pathname: string): 'lab' | 'about' {
  return pathname.replace(/\/$/, '') === '/about' ? 'about' : 'lab';
}

const DEFAULT_VOICE = 'Callirrhoe';

/** Cross-backend prebuilt voices (supported on both Vertex AI and Developer API v1beta). */
const VOICE_OPTIONS: readonly { name: string; tone: string }[] = [
  { name: 'Achernar', tone: 'Soft' },
  { name: 'Achird', tone: 'Friendly' },
  { name: 'Algenib', tone: 'Gravelly' },
  { name: 'Algieba', tone: 'Smooth' },
  { name: 'Alnilam', tone: 'Firm' },
  { name: 'Aoede', tone: 'Breezy' },
  { name: 'Autonoe', tone: 'Bright' },
  { name: 'Callirrhoe', tone: 'Easy-going' },
  { name: 'Charon', tone: 'Informative' },
  { name: 'Despina', tone: 'Smooth' },
  { name: 'Enceladus', tone: 'Breathy' },
  { name: 'Erinome', tone: 'Clear' },
  { name: 'Fenrir', tone: 'Excitable' },
  { name: 'Gacrux', tone: 'Mature' },
  { name: 'Iapetus', tone: 'Clear' },
  { name: 'Kore', tone: 'Firm' },
  { name: 'Laomedeia', tone: 'Upbeat' },
  { name: 'Leda', tone: 'Youthful' },
  { name: 'Orus', tone: 'Firm' },
  { name: 'Puck', tone: 'Upbeat' },
  { name: 'Pulcherrima', tone: 'Forward' },
  { name: 'Rasalgethi', tone: 'Informative' },
  { name: 'Sadachbia', tone: 'Lively' },
  { name: 'Sadaltager', tone: 'Knowledgeable' },
  { name: 'Schedar', tone: 'Even' },
  { name: 'Sulafat', tone: 'Warm' },
  { name: 'Umbriel', tone: 'Easy-going' },
  { name: 'Vindemiatrix', tone: 'Gentle' },
  { name: 'Zephyr', tone: 'Bright' },
  { name: 'Zubenelgenubi', tone: 'Casual' },
];

interface Settings {
  seeResults: boolean;
  googleSearch: boolean;
  imageSearchGrounding: boolean;
  policy: ToolChangePolicy;
  voice: string;
  voiceExplicit?: boolean;
  disabledGroups: string[];
}

function loadSettings(): Settings {
  const d: Settings = {
    seeResults: true,
    googleSearch: false,
    imageSearchGrounding: false,
    policy: 'superset',
    voice: '',
    disabledGroups: [],
  };
  try {
    const parsed = JSON.parse(
      localStorage.getItem(SETTINGS_KEY) ?? '{}',
    ) as Partial<Settings>;
    const merged = { ...d, ...parsed };
    // Migrate pre-voice-selector stored default ('Puck') to server default ('Callirrhoe').
    if (!parsed.voiceExplicit && merged.voice === 'Puck') {
      merged.voice = '';
    }
    return merged;
  } catch {
    return d;
  }
}

function realAudio(): AudioIO {
  const mic = new Mic();
  const player = new Player();
  return {
    startMic: (cb) => mic.start(cb),
    stopMic: () => mic.stop(),
    setOutputFormat: (m) => player.setRate(m),
    play: (pcm) => player.feed(pcm),
    interrupt: () => player.flush(),
    close: () => player.close(),
  };
}

@customElement('webmcp-lab')
export class WebmcpLab extends LitElement {
  @state() private assets: Asset[] = [];
  @state() private selectedId: string | null = null;
  @state() private settings = loadSettings();
  @state() private running: string[] = [];
  @state() private manualTool = 'generate_image';
  @state() private manualArgs = SAMPLE_TOOL_ARGS.generate_image;
  @state() private manualOut = '';
  @state() private showTextBar = false;
  @state() private quickText = '';
  @state() private toolbarError = '';
  @state() private tick = 0;
  @state() private confirmClear = false;
  @state() private redoing = false;
  @state() private redoError = '';
  @state() private undo: {
    assets: Asset[];
    selectedId: string | null;
    label: string;
  } | null = null;
  private undoTimer = 0;
  private undoPaused = false;
  @state() private pendingUpload: {
    prompt: string;
    promise: Promise<File[]>;
    resolve: (files: File[]) => void;
    reject: (err: Error) => void;
  } | null = null;
  @state() private dragOver = false;
  @state() private view: 'lab' | 'about' = viewFor(location.pathname);
  @state() private serverConfig: ServerConfig | null = null;
  @state() private savedApiKey = '';
  @state() private apiKeyDraft = '';
  @state() private showApiKeyPanel = false;
  @state() private revealApiKey = false;
  @state() private apiKeyNotice = '';
  @state() private statusAnnouncement = '';
  @state() private listedToolsCount: number | null = null;
  private clearTriggerEl: HTMLElement | null = null;

  readonly board = new Board();
  readonly keyStore = new ApiKeyStore();
  readonly ffmpeg = new FfmpegRunner();
  readonly host = new ToolHost((signal, requestUserInteraction) => ({
    board: this.board,
    ffmpeg: this.ffmpeg,
    signal,
    requestUserInteraction,
    fetch: withApiKeyHeader(
      (...a) => fetch(...a),
      () => (this.serverConfig?.allowClientKey ? this.savedApiKey : ''),
    ),
    pickFiles: (prompt, sig) => this.pickFiles(prompt, sig),
    groundImageSearch: () => this.settings.imageSearchGrounding,
  }));
  readonly live = new LiveClient(this.host, this.board, realAudio(), {
    seeResults: this.settings.seeResults,
    googleSearch: this.settings.googleSearch,
    policy: this.settings.policy,
    voice: this.settings.voice,
    getApiKey: () =>
      this.serverConfig?.allowClientKey ? this.savedApiKey : '',
    requiresClientKey: false,
    sid: TAB_SESSION_ID,
  });
  private urls = new Map<string, string>();

  override connectedCallback(): void {
    super.connectedCallback();
    this.board.addEventListener('change', () => {
      this.assets = this.board.list();
      if (this.selectedId !== this.board.selectedId) this.redoError = '';
      this.selectedId = this.board.selectedId;
      this.pruneUnusedUrls();
    });
    this.host.addEventListener(
      'running',
      () => (this.running = [...this.host.running]),
    );
    this.live.addEventListener('change', () => {
      if (
        this.live.errorCode === 'invalid_api_key' &&
        this.serverConfig?.allowClientKey
      ) {
        this.showApiKeyPanel = true;
        this.apiKeyNotice =
          'Your saved Gemini API key was rejected (invalid, expired, or deleted). Paste a valid key above.';
      }
      this.tick++;
    });
    // Calls Live didn't make (this UI, Chrome's agent, DevTools, the console)
    // go into the same log, tagged with who made them.
    this.host.addEventListener('call', (ev) => {
      const e = ev as ToolCallEvent;
      if (e.caller === 'live') return;
      this.live.addLog({
        kind: 'call',
        name: e.name,
        caller: e.caller,
        text: JSON.stringify(e.args),
      });
      this.live.addLog({
        kind: e.result.error ? 'error' : 'result',
        name: e.name,
        caller: e.caller,
        text: e.result.error
          ? String(e.result.error)
          : `${typeof e.result.asset_id === 'string' ? e.result.asset_id : 'ok'} (${e.ms} ms)`,
      });
      if (
        e.result.error &&
        this.serverConfig?.allowClientKey &&
        (/invalid or expired gemini api key/i.test(String(e.result.error)) ||
          /gemini api key required/i.test(String(e.result.error)))
      ) {
        this.showApiKeyPanel = true;
        this.apiKeyNotice = /gemini api key required/i.test(
          String(e.result.error),
        )
          ? 'Enter your Gemini Developer API key above to use AI image generation or voice.'
          : 'Your saved Gemini API key was rejected (invalid, expired, or deleted). Paste a valid key above.';
      }
      this.sendToolBeacon(
        e.name,
        e.caller === 'external' ? 'other_agent' : 'app',
        !e.result.error,
        e.ms,
      );
    });
    this.host.addEventListener('toolactivated', (ev) => {
      const e = ev as ToolLifecycleEvent;
      if (e.caller === 'external') {
        this.live.addLog({
          kind: 'info',
          name: e.toolName,
          caller: 'external',
          text: `${e.toolName} activated`,
        });
      }
    });
    this.host.addEventListener('toolcancel', (ev) => {
      const e = ev as ToolLifecycleEvent;
      if (e.caller === 'external') {
        this.live.addLog({
          kind: 'cancel',
          name: e.toolName,
          caller: 'external',
          text: `${e.toolName} cancelled`,
        });
      }
    });
    window.addEventListener('popstate', this.onPop);
    window.addEventListener('keydown', this.onUndoKey);
    this.syncDocumentTitle();
    this.ensureAboutLoaded();
    this.board.addEventListener('removed', (e) =>
      this.offerUndo(e as RemovedEvent),
    );
    const ready = this.init();
    this.host.waitForToolsUntil(ready);
    void ready;
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('popstate', this.onPop);
    window.removeEventListener('keydown', this.onUndoKey);
    clearTimeout(this.undoTimer);
    this.live.stop();
    this.host.close();
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has('view')) {
      this.syncDocumentTitle();
    }
    if (changed.has('confirmClear')) {
      if (this.confirmClear) {
        const cancelBtn = this.renderRoot.querySelector<HTMLButtonElement>(
          '.confirm .confirm-cancel',
        );
        cancelBtn?.focus();
      } else if (this.clearTriggerEl?.isConnected) {
        this.clearTriggerEl.focus();
        this.clearTriggerEl = null;
      }
    }
    if (changed.has('pendingUpload')) {
      const dlg = this.renderRoot.querySelector<HTMLDialogElement>(
        'dialog.upload-prompt',
      );
      if (dlg && this.pendingUpload && !dlg.open) {
        try {
          dlg.showModal();
        } catch {
          // Ignore if already open or detached during teardown.
        }
      }
    }
    if (changed.has('undo')) {
      const toast =
        this.renderRoot.querySelector<HTMLElement>('.toast[popover]');
      if (toast && this.undo && typeof toast.showPopover === 'function') {
        try {
          if (!toast.matches(':popover-open')) toast.showPopover();
        } catch {
          // Ignore if detached.
        }
      }
    }
  }

  private async init(): Promise<void> {
    await this.board.open();
    if (!this.isConnected) return;
    await this.loadServerConfig();
    if (!this.isConnected) return;
    const off = new Set(
      this.settings.disabledGroups.flatMap((g) => TOOL_GROUPS[g] ?? []),
    );
    await this.host.register(TOOLS.filter((t) => !off.has(t.name)));
    if (!this.isConnected) {
      this.host.unregisterAll();
    }
  }

  private async loadServerConfig(): Promise<void> {
    try {
      const resp = await fetch('/api/config', {
        cache: 'no-store',
        headers: {
          'X-Session-Id': TAB_SESSION_ID,
          'X-WebMCP-Surface': this.host.diagnostics.surface,
        },
      });
      if (!resp.ok) return;
      const cfg = (await resp.json()) as ServerConfig;
      this.serverConfig = cfg;
      this.live.options.requiresClientKey = !!cfg.requiresClientKey;
      if (cfg.allowClientKey) {
        const stored = await this.keyStore.load();
        this.savedApiKey = stored;
        this.apiKeyDraft = stored;
        if (
          cfg.requiresClientKey &&
          !stored &&
          this.manualTool === 'generate_image'
        ) {
          this.manualTool = 'filter_image';
          this.manualArgs = SAMPLE_TOOL_ARGS.filter_image;
        }
      }
    } catch {
      // Offline / unit-test harness without /api/config: keep default server mode.
    }
  }

  private sendToolBeacon(
    tool: string,
    caller: 'app' | 'other_agent',
    ok: boolean,
    ms: number,
  ): void {
    if (!this.serverConfig?.telemetry) return;
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.sendBeacon !== 'function'
    ) {
      return;
    }
    try {
      const payload = JSON.stringify({
        tool,
        caller,
        ok,
        ms: Math.max(0, Math.round(ms)),
        sid: TAB_SESSION_ID,
      });
      navigator.sendBeacon(
        '/api/telemetry',
        new Blob([payload], { type: 'application/json' }),
      );
    } catch {
      // Fire-and-forget telemetry never blocks tool execution.
    }
  }

  private async saveApiKey(e: Event): Promise<void> {
    e.preventDefault();
    const cleaned = this.apiKeyDraft.trim();
    if (!cleaned) {
      await this.clearApiKey();
      return;
    }
    await this.keyStore.save(cleaned);
    this.savedApiKey = cleaned;
    this.apiKeyDraft = cleaned;
    this.revealApiKey = false;
    this.apiKeyNotice = 'Saved to browser IndexedDB.';
    this.announce('Gemini API key saved to browser IndexedDB.');
    this.showApiKeyPanel = false;
    if (
      this.live.errorCode === 'invalid_api_key' ||
      /api key/i.test(this.live.error)
    ) {
      this.live.error = '';
      this.live.errorCode = '';
      this.tick++;
    }
  }

  private async clearApiKey(): Promise<void> {
    await this.keyStore.clear();
    this.savedApiKey = '';
    this.apiKeyDraft = '';
    this.revealApiKey = false;
    this.apiKeyNotice = 'Removed key from IndexedDB.';
    this.announce('Removed Gemini API key from IndexedDB.');
    if (this.serverConfig?.requiresClientKey) {
      this.showApiKeyPanel = true;
    }
  }

  /** Any delete (button, Delete key, or an agent's tool call) can be undone. */
  private offerUndo(e: RemovedEvent): void {
    clearTimeout(this.undoTimer);
    this.undoPaused = false;
    const n = e.assets.length;
    this.undo = {
      assets: e.assets,
      selectedId: e.selectedId,
      label: n === 1 ? `Deleted ${e.assets[0].name}` : `Cleared ${n} assets`,
    };
    this.scheduleUndoDismiss();
  }

  private scheduleUndoDismiss(): void {
    clearTimeout(this.undoTimer);
    if (!this.undo || this.undoPaused) return;
    this.undoTimer = window.setTimeout(() => {
      if (!this.undoPaused) {
        this.undo = null;
        this.pruneUnusedUrls();
      }
    }, 6000);
  }

  private pauseUndoDismiss(): void {
    this.undoPaused = true;
    clearTimeout(this.undoTimer);
  }

  private resumeUndoDismiss(): void {
    this.undoPaused = false;
    this.scheduleUndoDismiss();
  }

  private dismissUndo(): void {
    clearTimeout(this.undoTimer);
    this.undoPaused = false;
    this.undo = null;
    this.pruneUnusedUrls();
  }

  private async undoDelete(): Promise<void> {
    const u = this.undo;
    if (!u) return;
    clearTimeout(this.undoTimer);
    this.undoPaused = false;
    this.undo = null;
    await this.board.restore(u.assets, u.selectedId);
  }

  private onUndoKey = (e: KeyboardEvent) => {
    if (
      !this.undo ||
      e.key.toLowerCase() !== 'z' ||
      !(e.metaKey || e.ctrlKey) ||
      e.shiftKey
    )
      return;
    const t = e.composedPath()[0] as HTMLElement;
    if (t?.matches?.('input, textarea, select')) return;
    e.preventDefault();
    void this.undoDelete();
  };

  /** Can the asset be remade with quality "high"? (needs its prompt; edits/refs need their sources). */
  private canRedoHigh(a: Asset): boolean {
    if (!a.prompt || a.quality === 'high') return false;
    if (a.source === 'generate_image')
      return a.parents.every((id) => !!this.board.get(id));
    return (
      a.source === 'edit_image' &&
      !!a.parents[0] &&
      a.parents.every((id) => !!this.board.get(id))
    );
  }

  /**
   * Remakes the selected image with Nano Banana 3 through the same tool
   * path an agent uses, and adds it as a new asset next to the original.
   */
  private async redoHigh(a: Asset): Promise<void> {
    this.redoing = true;
    this.redoError = '';
    const args: Record<string, unknown> =
      a.source === 'generate_image'
        ? {
            prompt: a.prompt,
            aspect_ratio: nearestAspect(a.width, a.height),
            quality: 'high',
            ...(a.parents.length ? { reference_asset_ids: a.parents } : {}),
            ...(a.grounded ? { ground_with_search: true } : {}),
          }
        : {
            asset_id: a.parents[0],
            instruction: a.prompt,
            quality: 'high',
            ...(a.parents.length > 1
              ? { reference_asset_ids: a.parents.slice(1) }
              : {}),
            ...(a.grounded ? { ground_with_search: true } : {}),
          };
    const r = await this.host.call(
      a.source,
      args,
      new AbortController().signal,
    );
    this.redoing = false;
    if (r.error) this.redoError = String(r.error);
  }

  private async loadSampleImage(): Promise<void> {
    const { blob, width, height } = await renderSamplePosterBlob();
    await this.board.add({
      mimeType: blob.type || 'image/png',
      blob,
      width,
      height,
      source: 'sample',
      parents: [],
      name: 'harbor-dusk.png',
    });
    this.announce('Added sample image harbor-dusk.png to the board.');
  }

  private async runToolbarTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    this.toolbarError = '';
    const r = await this.host.call(name, args, new AbortController().signal);
    if (r.error) {
      this.toolbarError = String(r.error);
      this.announce(`${name} failed: ${String(r.error)}`);
    } else {
      this.announce(`${name} finished.`);
    }
  }

  private async applyQuickText(e: Event, assetId: string): Promise<void> {
    e.preventDefault();
    const content = this.quickText.trim();
    if (!content) return;
    this.showTextBar = false;
    this.quickText = '';
    await this.runToolbarTool('add_text', {
      asset_id: assetId,
      text: content,
      position: 'bottom',
      size: 'medium',
      color: 'white',
      style: 'outline',
    });
  }

  private modelLabel(a: Asset) {
    if (!a.model) return nothing;
    const names: Record<string, string> = {
      'gemini-nano-banana-3': 'Nano Banana 3',
      'gemini-nano-banana-2.1': 'Nano Banana 2.1',
      'gemini-3.1-flash-lite-image': 'Flash-Lite Image',
    };
    const name = names[a.model] ?? a.model.replace(/^gemini-/, '');
    return html`<span class="badge-q ${a.quality ?? 'fast'}" title=${a.model}>${name} · ${a.quality ?? 'fast'}</span>`;
  }

  private downloadName(a: Asset): string {
    const base =
      a.name
        .replace(/\.(png|jpe?g|webp|gif|mp4)$/i, '')
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '') || a.id;
    return `${base}.${extFor(a.mimeType)}`;
  }

  private renderClear() {
    const n = this.assets.length;
    if (!n) return nothing;
    return this.confirmClear
      ? html`<span class="confirm" role="group" aria-label="Confirm clearing the board">
          <span>Delete ${n} asset${n === 1 ? '' : 's'}?</span>
          <button type="button" class="danger" @click=${() => {
            this.confirmClear = false;
            this.clearTriggerEl = null;
            void this.board.clear();
          }}>Delete</button>
          <button type="button" class="confirm-cancel" @click=${() => {
            this.confirmClear = false;
          }}>Cancel</button>
        </span>`
      : html`<button type="button" class="quiet" @click=${(e: Event) => {
          this.clearTriggerEl = e.currentTarget as HTMLElement;
          this.confirmClear = true;
        }}>Clear board</button>`;
  }

  private syncDocumentTitle(): void {
    document.title =
      this.view === 'about'
        ? 'What is WebMCP? — WebMCP × Gemini Live'
        : 'WebMCP × Gemini Live';
  }

  private announce(message: string): void {
    // Reset before assigning so repeated identical notices re-announce.
    this.statusAnnouncement = '';
    queueMicrotask(() => {
      this.statusAnnouncement = message;
    });
  }

  private skipToMain(e: Event): void {
    e.preventDefault();
    const main = this.renderRoot.querySelector<HTMLElement>('#main-content');
    main?.focus();
  }

  private ensureAboutLoaded(): void {
    if (this.view === 'about' && !customElements.get('webmcp-about')) {
      void import('./about-view');
    }
  }

  private onPop = () => {
    this.view = viewFor(location.pathname);
    this.ensureAboutLoaded();
  };

  /** Client-side navigation; the voice session keeps running on /about. */
  private go(e: Event, path: string): void {
    e.preventDefault();
    history.pushState(null, '', path);
    this.view = viewFor(location.pathname);
    this.ensureAboutLoaded();
    if (!path.includes('#')) window.scrollTo(0, 0);
  }

  private save(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
  }

  private url(a: Asset): string {
    let u = this.urls.get(a.id);
    if (!u) {
      u = URL.createObjectURL(a.blob);
      this.urls.set(a.id, u);
    }
    return u;
  }

  private pruneUnusedUrls(): void {
    const keep = new Set(this.assets.map((a) => a.id));
    if (this.undo) {
      for (const a of this.undo.assets) keep.add(a.id);
    }
    for (const [id, u] of this.urls) {
      if (!keep.has(id)) {
        URL.revokeObjectURL(u);
        this.urls.delete(id);
      }
    }
  }

  private async toggleGroup(group: string, on: boolean): Promise<void> {
    const names = TOOL_GROUPS[group];
    if (on)
      await this.host.register(TOOLS.filter((t) => names.includes(t.name)));
    else this.host.unregister(names);
    const disabled = new Set(this.settings.disabledGroups);
    if (on) disabled.delete(group);
    else disabled.add(group);
    this.save({ disabledGroups: [...disabled] });
  }

  private async runManual(): Promise<void> {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(this.manualArgs || '{}') as Record<string, unknown>;
    } catch {
      this.manualOut = 'Arguments are not valid JSON.';
      return;
    }
    this.manualOut = 'Running...';
    const started = performance.now();
    const r = await this.host.call(
      this.manualTool,
      args,
      new AbortController().signal,
    );
    const ms = Math.round(performance.now() - started);
    this.manualOut = `${ms} ms\n${JSON.stringify(r, null, 2)}`;
    this.announce(
      r.error
        ? `${this.manualTool} failed: ${String(r.error)}`
        : `${this.manualTool} finished in ${ms} milliseconds.`,
    );
  }

  private pickFiles(prompt?: string, signal?: AbortSignal): Promise<File[]> {
    if (this.pendingUpload) {
      if (prompt) {
        this.pendingUpload = { ...this.pendingUpload, prompt };
      }
      return this.pendingUpload.promise;
    }
    let resolveFn!: (files: File[]) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<File[]>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        this.pendingUpload = null;
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('Upload cancelled.'));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      resolveFn = (files) => {
        cleanup();
        resolve(files);
      };
      rejectFn = (err) => {
        cleanup();
        reject(err);
      };
    });
    if (!signal?.aborted) {
      this.pendingUpload = {
        prompt:
          prompt ||
          'Choose or drop a PNG, JPEG or WebP image to add to the board.',
        promise,
        resolve: resolveFn,
        reject: rejectFn,
      };
      queueMicrotask(() => {
        const input =
          this.renderRoot.querySelector<HTMLInputElement>('.upload input');
        try {
          input?.showPicker?.();
        } catch {
          // Browser suppressed automatic file picker without user activation;
          // the stage upload prompt card remains visible for the user to click or drop.
        }
      });
    }
    return promise;
  }

  private cancelPendingUpload(): void {
    const pending = this.pendingUpload;
    this.pendingUpload = null;
    pending?.reject(new Error('Upload cancelled by the user.'));
  }

  private async ingestFiles(files: File[]): Promise<void> {
    if (this.pendingUpload) {
      const pending = this.pendingUpload;
      this.pendingUpload = null;
      pending.resolve(files);
      return;
    }
    const valid = files.filter((file) =>
      /^image\/(png|jpeg|webp)$/.test(file.type),
    );
    if (!valid.length) return;
    const dims = await decodeImageSizes(valid);
    await this.board.addMany(
      valid.map((file, i) => ({
        mimeType: file.type,
        blob: file,
        ...dims[i],
        source: 'upload',
        parents: [],
        name: file.name.slice(0, 60),
      })),
    );
  }

  private async onUpload(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    if (files.length) await this.ingestFiles(files);
  }

  private onStageDragOver = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    this.dragOver = true;
  };

  private onStageDragLeave = () => {
    this.dragOver = false;
  };

  private onStageDrop = (e: DragEvent) => {
    e.preventDefault();
    this.dragOver = false;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) void this.ingestFiles(files);
  };

  override render() {
    void this.tick;
    const sel = this.selectedId ? this.board.get(this.selectedId) : undefined;
    const live = this.live;
    const isTaskActive = this.running.length > 0 || this.redoing;
    return html`
      <a class="skip-link" href="#main-content" @click=${(e: Event) => this.skipToMain(e)}>Skip to main content</a>
      <header>
        <a
          class="brand"
          href="/"
          title=${this.serverConfig?.version ? `WebMCP × Gemini Live ${this.serverConfig.version}${this.serverConfig.commit ? ` (${this.serverConfig.commit})` : ''}` : 'WebMCP × Gemini Live'}
          @click=${(e: Event) => this.go(e, '/')}
        >${this.view === 'lab' ? html`<h1>WebMCP × Gemini Live</h1>` : html`<span class="brand-title">WebMCP × Gemini Live</span>`}</a>
        <a
          class="badge ${this.host.mode}"
          href="/about#4-this-app-the-webmcp-path-vs-the-in-app-registry"
          title="How tools are registered and called (opens the explainer)"
          @click=${(e: Event) => this.go(e, '/about#4-this-app-the-webmcp-path-vs-the-in-app-registry')}
        >
          ${this.host.mode === 'webmcp' ? `WebMCP: ${this.host.diagnostics.surface}` : 'WebMCP unavailable: in-app registry'}
        </a>
        <span class="spacer"></span>
        <nav aria-label="Views">
          <a href="/" aria-current=${this.view === 'lab' ? 'page' : 'false'} @click=${(e: Event) => this.go(e, '/')}>Studio</a>
          <a href="/about" aria-current=${this.view === 'about' ? 'page' : 'false'} @click=${(e: Event) => this.go(e, '/about')}>What is WebMCP?</a>
        </nav>
        ${
          this.serverConfig?.allowClientKey
            ? html`<button
                type="button"
                class="key-btn ${this.savedApiKey ? 'has-key' : 'needs-key'}"
                aria-expanded=${this.showApiKeyPanel ? 'true' : 'false'}
                @click=${() => {
                  this.showApiKeyPanel = !this.showApiKeyPanel;
                  this.apiKeyNotice = '';
                }}
              >
                ${this.savedApiKey ? `API key: ${maskApiKey(this.savedApiKey)}` : 'Set Gemini API key'}
              </button>`
            : nothing
        }
        ${
          live.state === 'live' || live.state === 'connecting'
            ? html`<button class="stop" @click=${() => live.stop()}>${live.state === 'connecting' ? 'Connecting…' : 'End session'}</button>`
            : html`<button class="primary" @click=${() => {
                if (this.serverConfig?.requiresClientKey && !this.savedApiKey) {
                  this.showApiKeyPanel = true;
                }
                void live.start();
              }}>Start voice session</button>`
        }
      </header>
      ${
        this.serverConfig?.allowClientKey && this.showApiKeyPanel
          ? html`<section class="key-panel" aria-label="Gemini API key settings">
              <form @submit=${(e: Event) => void this.saveApiKey(e)}>
                <label for="gemini-api-key-input">
                  <strong>Gemini Developer API key</strong>
                  <span class="key-meta">(${this.serverConfig.authMode === 'byok' ? 'BYOK mode — stored locally in IndexedDB' : 'Optional client key — stored locally in IndexedDB'})</span>
                </label>
                <div class="key-row">
                  <input
                    id="gemini-api-key-input"
                    type=${this.revealApiKey ? 'text' : 'password'}
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="AIza…"
                    aria-describedby="api-key-storage-hint api-key-scope-hint"
                    .value=${this.apiKeyDraft}
                    @input=${(e: Event) => {
                      this.apiKeyDraft = (e.target as HTMLInputElement).value;
                      this.apiKeyNotice = '';
                    }}
                  />
                  <button type="button" @click=${() => (this.revealApiKey = !this.revealApiKey)}>
                    ${this.revealApiKey ? 'Hide' : 'Show'}
                  </button>
                  <button type="submit" class="primary">Save key</button>
                  ${
                    this.savedApiKey
                      ? html`<button type="button" @click=${() => void this.clearApiKey()}>Clear</button>`
                      : nothing
                  }
                </div>
                <p id="api-key-storage-hint" class="key-hint">
                  <strong>Never stored, cached, or logged on this server.</strong> Saved only in this browser's IndexedDB (<code>webmcp-live-keys</code>) and forwarded ephemerally over TLS to Google's Gemini API (<code>generativelanguage.googleapis.com</code>) for each request or voice session, then discarded immediately.
                </p>
                <p id="api-key-scope-hint" class="key-hint">
                  15 of 17 local board, Canvas &amp; <code>ffmpeg.wasm</code> tools work with no key; an API key is only needed for voice sessions and AI image generation/editing. You can clear it here anytime or create/revoke a dedicated key in <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noopener noreferrer">Google AI Studio</a>.
                  ${this.apiKeyNotice ? html` <strong>${this.apiKeyNotice}</strong>` : nothing}
                </p>
              </form>
            </section>`
          : nothing
      }
      ${
        live.error
          ? html`<p class="error" role="alert">
              ${live.error}${
                this.serverConfig?.allowClientKey &&
                (live.errorCode === 'invalid_api_key' ||
                  live.error.includes('(1006)') ||
                  /api key/i.test(live.error))
                  ? html` <a
                      href="https://aistudio.google.com/api-keys"
                      target="_blank"
                      rel="noopener noreferrer"
                      >Manage keys in Google AI Studio →</a
                    >`
                  : nothing
              }
            </p>`
          : nothing
      }
      ${
        live.state === 'live' && live.rejected.length
          ? html`<p class="warn" role="alert">
            Live started with ${live.declared} of ${live.declared + live.rejected.length} tools; the server refused
            ${live.rejected.length}: ${live.rejected.slice(0, 3).join('; ')}${live.rejected.length > 3 ? '; …' : ''}
          </p>`
          : nothing
      }
      <main id="main-content" tabindex="-1" class=${this.view === 'about' ? 'about-main' : ''}>
        ${this.view === 'about' ? html`<webmcp-about></webmcp-about>` : nothing}
        <section class="board" aria-label="Board" ?hidden=${this.view !== 'lab'}>
          <div
            class="stage ${this.dragOver ? 'drag-over' : ''}"
            @dragover=${this.onStageDragOver}
            @dragleave=${this.onStageDragLeave}
            @drop=${this.onStageDrop}
          >
            <div class="stage-glow ${isTaskActive ? 'task' : ''}" aria-hidden="true"></div>
            ${
              sel && !sel.mimeType.startsWith('video/')
                ? html`<img class="stage-ambient" src=${this.url(sel)} alt="" aria-hidden="true" />`
                : nothing
            }
            ${
              this.pendingUpload
                ? html`<dialog
                    class="upload-prompt"
                    aria-labelledby="upload-prompt-title"
                    closedby="any"
                    @cancel=${(e: Event) => {
                      e.preventDefault();
                      this.cancelPendingUpload();
                    }}
                    @close=${() => {
                      if (this.pendingUpload) this.cancelPendingUpload();
                    }}
                    @dragover=${this.onStageDragOver}
                    @drop=${this.onStageDrop}
                  >
                    <h1 id="upload-prompt-title">Upload an image</h1>
                    <p>${this.pendingUpload.prompt}</p>
                    <div class="upload-actions">
                      <label class="upload-cta">
                        Choose image…
                        <input type="file" accept="image/png,image/jpeg,image/webp" multiple @change=${this.onUpload} />
                      </label>
                      <button type="button" autofocus @click=${() => this.cancelPendingUpload()}>Cancel</button>
                    </div>
                  </dialog>`
                : nothing
            }
            ${
              sel
                ? html`${
                    isAnimation(sel.mimeType) &&
                    sel.mimeType.startsWith('video/')
                      ? html`<video
                          class="stage-media"
                          src=${this.url(sel)}
                          controls
                          ?autoplay=${!matchMedia('(prefers-reduced-motion: reduce)').matches}
                          loop
                          muted
                          playsinline
                          aria-label=${sel.prompt ?? sel.name}
                        ></video>`
                      : html`<img class="stage-media" src=${this.url(sel)} alt=${sel.prompt ?? sel.name} />`
                  }
                  ${
                    !isAnimation(sel.mimeType)
                      ? this.renderStageToolbar(sel, isTaskActive)
                      : nothing
                  }
                  <div class="caption">
                    <a class="download" href=${this.url(sel)} download=${this.downloadName(sel)} title="Download this asset">↓ Download</a>
                    <b><bdi dir="ltr">${sel.id}</bdi></b> · ${sel.width}×${sel.height} · <bdi dir="ltr">${sel.source}</bdi>${sel.parents.length ? ` from ${sel.parents.join(', ')}` : ''}
                    ${this.modelLabel(sel)}
                    ${
                      sel.grounded
                        ? html`<span class="badge-ground" title=${groundingTooltip(sel)}>Search-grounded</span>`
                        : nothing
                    }
                    ${
                      this.canRedoHigh(sel)
                        ? html`<button class="redo" ?disabled=${this.redoing} @click=${() => void this.redoHigh(sel)} title="Run the same ${sel.source === 'generate_image' ? 'prompt' : 'edit'} with Nano Banana 3 (about 10 s); the result is added as a new asset">
                          ${this.redoing ? html`${renderSpinner()} Making high-quality version…` : '✦ Redo in high quality'}
                        </button>`
                        : nothing
                    }
                    ${sel.prompt ? html`<div class="caption-prompt"><i dir="auto">${renderProseWithBdi(sel.prompt)}</i></div>` : nothing}
                    ${this.renderGroundingSources(sel)}
                    ${this.redoError || this.toolbarError ? html`<div class="redo-error" role="alert">${this.redoError || this.toolbarError}</div>` : nothing}
                  </div>`
                : html`<div class="empty">
                    <span>The board is empty. Start a voice session, </span>
                    <label class="empty-upload">upload an image<input type="file" accept="image/png,image/jpeg,image/webp" multiple @change=${this.onUpload} /></label><span>, or </span>
                    <button type="button" class="empty-sample" @click=${() => void this.loadSampleImage()}>try with a sample image</button><span>.</span>
                  </div>`
            }
            ${this.running.length ? html`<p class="busy" aria-live="polite">${renderSpinner()} Running ${this.running.join(', ')}…</p>` : nothing}
          </div>
          <div class="strip-bar">
            <span class="count">${this.assets.length} asset${this.assets.length === 1 ? '' : 's'}</span>
            ${this.renderClear()}
          </div>
          <div class="strip">
            <board-thumbs
              .assets=${this.assets}
              .selectedId=${this.selectedId}
              .urlFor=${(a: Asset) => this.url(a)}
              @select=${(e: CustomEvent<{ id: string }>) => this.board.select(e.detail.id)}
              @delete=${(e: CustomEvent<{ id: string }>) => void this.board.delete(e.detail.id)}
            ></board-thumbs>
            <label class="upload" title="Upload images">
              <span aria-hidden="true">+</span><span class="sr">Upload images</span>
              <input type="file" accept="image/png,image/jpeg,image/webp" multiple @change=${this.onUpload} />
            </label>
          </div>
        </section>
        <aside ?hidden=${this.view !== 'lab'}>
          <section class="transcript" tabindex="0" aria-label="Conversation" aria-live="polite">
            ${live.transcript.length === 0 ? html`<p class="hint">Try: "Make a poster of a lighthouse at dusk, then add the title Harbor Nights."</p>` : nothing}
            ${live.transcript.map(
              (l) => html`<div class="turn ${l.role}">
                <p class=${l.role} dir="auto">${renderProseWithBdi(l.text)}</p>
                ${
                  l.role === 'model' && l.grounding?.sources?.length
                    ? html`<div
                        class="grounding-sources transcript-sources"
                        aria-label="Live voice search sources"
                      >
                        ${l.grounding.sources
                          .filter((s) => isSafeHttpUri(s.uri))
                          .map(
                            (s) =>
                              html`<a
                                class="source-pill"
                                href=${s.uri}
                                target="_blank"
                                rel="noopener noreferrer"
                                title=${s.uri}
                                >${sourceLabel(s.title, s.uri)}</a
                              >`,
                          )}
                      </div>`
                    : nothing
                }
              </div>`,
            )}
          </section>
          <form
            @submit=${(e: Event) => {
              e.preventDefault();
              const input = (e.target as HTMLFormElement).elements.namedItem(
                'text',
              ) as HTMLInputElement;
              if (input.value.trim() && live.state === 'live')
                live.sendText(input.value.trim());
              input.value = '';
            }}
          >
            <input name="text" dir="auto" placeholder=${live.state === 'live' ? 'Type to the agent…' : 'Start a session to talk or type'} ?disabled=${live.state !== 'live'} aria-label="Message" />
          </form>
          <div class="segmented-list" role="group" aria-label="Inspector panels">
            <details open>
              <summary><span>Tool calls</span>${renderChevron()}</summary>
              <ol class="log" tabindex="0" aria-label="Tool call log">
                ${live.log
                  .toReversed()
                  .slice(0, 60)
                  .map(
                    (e) =>
                      html`<li class=${e.kind}><time>${new Date(e.at).toLocaleTimeString()}</time> ${e.name ? html`<b><bdi dir="ltr">${e.name}</bdi></b>` : nothing} ${e.caller ? html`<span class="caller ${e.caller}" title=${e.caller === 'external' ? 'Called through document.modelContext by something other than this app (Chrome agent, DevTools, extension, console)' : "Called from this app's UI (Run a tool by hand, Redo)"}>${e.caller === 'external' ? 'other agent' : 'app UI'}</span>` : nothing} ${e.duplicateOf ? html`<span class="dup" title=${`Same tool and arguments as call ${e.duplicateOf} less than 2 s earlier`}>duplicate</span>` : nothing} <bdi dir="ltr">${e.text}</bdi></li>`,
                  )}
              </ol>
            </details>
            <details>
              <summary><span>Experiment settings</span>${renderChevron()}</summary>
              <label><input type="checkbox" .checked=${this.settings.seeResults} @change=${(
                e: Event,
              ) => {
                const on = (e.target as HTMLInputElement).checked;
                this.save({ seeResults: on });
                live.setSeeResults(on);
              }} /> Let the agent see results (attach the result image to the tool response)</label>
              <fieldset>
                <legend>Search grounding (opt-in)</legend>
                <label>
                  <input
                    type="checkbox"
                    aria-describedby="google-search-note"
                    .checked=${this.settings.googleSearch}
                    @change=${(e: Event) => {
                      const on = (e.target as HTMLInputElement).checked;
                      this.save({ googleSearch: on });
                      live.options.googleSearch = on;
                    }}
                  />
                  Google Search for Live voice
                </label>
                <span id="google-search-note" class="setting-note">
                  Lets the voice assistant look up current facts via Google Search (applies on the next voice session; uses Search quota).
                </span>
                <label>
                  <input
                    type="checkbox"
                    aria-describedby="image-search-note"
                    .checked=${this.settings.imageSearchGrounding}
                    @change=${(e: Event) => {
                      const on = (e.target as HTMLInputElement).checked;
                      this.save({ imageSearchGrounding: on });
                    }}
                  />
                  Web &amp; Image Search for image generation &amp; edits
                </label>
                <span id="image-search-note" class="setting-note">
                  Lets Nano Banana fetch real-world web and visual references (adds ~5–10 s and uses Search quota).
                </span>
              </fieldset>
              <label class="setting-row">
                <span>Voice</span>
                <select
                  aria-label="Voice"
                  aria-describedby=${live.state === 'live' || live.state === 'connecting' ? 'voice-session-note' : nothing}
                  .value=${this.settings.voice}
                  @change=${(e: Event) => {
                    const v = (e.target as HTMLSelectElement).value;
                    this.save({ voice: v, voiceExplicit: v !== '' });
                    live.options.voice = v;
                  }}
                >
                  <option value="" ?selected=${this.settings.voice === ''}>
                    Server default (${this.serverConfig?.liveVoice || DEFAULT_VOICE})
                  </option>
                  ${VOICE_OPTIONS.map(
                    (v) =>
                      html`<option value=${v.name} ?selected=${this.settings.voice === v.name}>${v.name} — ${v.tone}</option>`,
                  )}
                </select>
                ${
                  live.state === 'live' || live.state === 'connecting'
                    ? html`<span id="voice-session-note" class="setting-note">Applies on the next voice session.</span>`
                    : nothing
                }
              </label>
              <fieldset>
                <legend>When tools change mid-session</legend>
                ${(['superset', 'reconnect'] as const).map(
                  (p) =>
                    html`<label><input type="radio" name="policy" .checked=${this.settings.policy === p} @change=${() => {
                      this.save({ policy: p });
                      live.options.policy = p;
                    }} /> ${p === 'superset' ? 'Keep the original tools (disabled ones return an error)' : 'Reconnect Live with the new tools'}</label>`,
                )}
              </fieldset>
              <fieldset>
                <legend>Registered tool groups</legend>
                ${Object.keys(TOOL_GROUPS).map(
                  (g) =>
                    html`<label><input type="checkbox" .checked=${!this.settings.disabledGroups.includes(g)} @change=${(e: Event) => void this.toggleGroup(g, (e.target as HTMLInputElement).checked)} /> ${g}</label>`,
                )}
              </fieldset>
              <button
                type="button"
                ?disabled=${!this.assets.length}
                @click=${(e: Event) => {
                  this.clearTriggerEl = e.currentTarget as HTMLElement;
                  this.confirmClear = true;
                }}
              >
                Clear board…
              </button>
            </details>
            ${this.renderDiagnostics()}
            <details>
              <summary><span>Run a tool by hand</span>${renderChevron()}</summary>
              <select
                .value=${this.manualTool}
                @change=${(e: Event) => {
                  const next = (e.target as HTMLSelectElement).value;
                  this.manualTool = next;
                  this.manualArgs = SAMPLE_TOOL_ARGS[next] ?? '{}';
                  this.manualOut = '';
                }}
                aria-label="Tool"
              >
                ${TOOLS.map((t) => html`<option value=${t.name} ?selected=${t.name === this.manualTool}>${t.name}</option>`)}
              </select>
              <textarea rows="3" .value=${this.manualArgs} @input=${(e: Event) => (this.manualArgs = (e.target as HTMLTextAreaElement).value)} aria-label="Arguments (JSON)"></textarea>
              <button @click=${() => void this.runManual()}>Run</button>
              ${this.manualOut ? html`<pre tabindex="0" aria-label="Tool output">${this.manualOut}</pre>` : nothing}
            </details>
          </div>
        </aside>
      </main>
      <div class="toast-region" role="region" aria-label="Notifications">
        <div role="status" aria-live="polite" class="sr">${this.undo ? `${this.undo.label}. Undo available.` : this.statusAnnouncement}</div>
        ${
          this.undo
            ? html`<div
                class="toast"
                popover="manual"
                @focusin=${() => this.pauseUndoDismiss()}
                @focusout=${() => this.resumeUndoDismiss()}
                @pointerenter=${() => this.pauseUndoDismiss()}
                @pointerleave=${() => this.resumeUndoDismiss()}
              >
                <span>${this.undo.label}</span>
                <button type="button" @click=${() => void this.undoDelete()} title="Undo (Ctrl/Cmd+Z)">Undo</button>
                <button type="button" class="toast-close" aria-label="Dismiss notification" @click=${() => this.dismissUndo()}>×</button>
              </div>`
            : nothing
        }
      </div>
    `;
  }

  private renderStageToolbar(sel: Asset, disabled: boolean) {
    const stillAssets = this.assets.filter((a) => !isAnimation(a.mimeType));
    const canAnimate = stillAssets.length >= 2;
    return html`
      <div class="stage-toolbar-wrap">
        ${
          this.showTextBar
            ? html`<form
                class="quick-text-bar"
                @submit=${(e: Event) => void this.applyQuickText(e, sel.id)}
              >
                <input
                  type="text"
                  maxlength="200"
                  aria-label="Caption text"
                  placeholder="Add caption text…"
                  .value=${this.quickText}
                  @input=${(e: Event) =>
                    (this.quickText = (e.target as HTMLInputElement).value)}
                />
                <button
                  type="submit"
                  class="primary"
                  ?disabled=${disabled || !this.quickText.trim()}
                >
                  Apply
                </button>
                <button
                  type="button"
                  @click=${() => {
                    this.showTextBar = false;
                    this.quickText = '';
                  }}
                >
                  Cancel
                </button>
              </form>`
            : nothing
        }
        <div
          class="stage-toolbar"
          role="toolbar"
          aria-label="Quick local tools"
        >
          <button
            type="button"
            ?disabled=${disabled}
            title="Centre-crop to 1:1 square via WebMCP crop_image"
            @click=${() =>
              void this.runToolbarTool('crop_image', {
                asset_id: sel.id,
                aspect_ratio: '1:1',
              })}
          >
            Crop 1:1
          </button>
          <button
            type="button"
            ?disabled=${disabled}
            title="Rotate 90° clockwise via WebMCP rotate_flip_image"
            @click=${() =>
              void this.runToolbarTool('rotate_flip_image', {
                asset_id: sel.id,
                rotate: 90,
              })}
          >
            Rotate 90°
          </button>
          <select
            class="toolbar-select"
            aria-label="Apply filter"
            ?disabled=${disabled}
            @change=${(e: Event) => {
              const select = e.target as HTMLSelectElement;
              const filter = select.value;
              select.value = '';
              if (filter) {
                void this.runToolbarTool('filter_image', {
                  asset_id: sel.id,
                  filter,
                });
              }
            }}
          >
            <option value="">Filter…</option>
            ${Object.keys(FILTERS).map(
              (f) => html`<option value=${f}>${f}</option>`,
            )}
          </select>
          <button
            type="button"
            ?disabled=${disabled}
            aria-expanded=${this.showTextBar ? 'true' : 'false'}
            title="Draw a caption onto the image via WebMCP add_text"
            @click=${() => {
              this.showTextBar = !this.showTextBar;
              this.toolbarError = '';
            }}
          >
            Add text
          </button>
          <button
            type="button"
            ?disabled=${disabled || !canAnimate}
            title=${
              canAnimate
                ? 'Combine up to 4 recent still images into a GIF via WebMCP make_animation'
                : 'Add at least 2 still images to animate'
            }
            @click=${() =>
              void this.runToolbarTool('make_animation', {
                asset_ids: stillAssets.slice(-4).map((a) => a.id),
                format: 'gif',
                seconds_per_frame: 0.6,
              })}
          >
            Animate
          </button>
        </div>
      </div>
    `;
  }

  private renderGroundingSources(sel: Asset) {
    const sources = (sel.grounding?.sources ?? []).filter((s) =>
      isSafeHttpUri(s.uri),
    );
    if (!sources.length) return nothing;
    return html`<div
      class="grounding-sources"
      aria-label="Search grounding sources"
    >
      <span class="sources-label">Sources:</span>
      ${sources.map(
        (s) =>
          html`<a
            class="source-pill"
            href=${s.uri}
            target="_blank"
            rel="noopener noreferrer"
            title=${s.uri}
            >${sourceLabel(s.title, s.uri)}</a
          >`,
      )}
    </div>`;
  }

  private renderDiagnostics() {
    const d = this.host.diagnostics;
    const tm = (window as unknown as { toolManager?: unknown }).toolManager;
    const mc = (document as unknown as { modelContext?: unknown }).modelContext;
    return html`<details>
      <summary><span>WebMCP diagnostics</span>${renderChevron()}</summary>
      <dl class="diag">
        ${
          this.serverConfig?.version
            ? html`<dt>App version</dt>
                <dd>
                  ${this.serverConfig.version}${
                    this.serverConfig.commit
                      ? ` (${this.serverConfig.commit})`
                      : ''
                  }
                </dd>`
            : nothing
        }
        <dt>Tab session</dt>
        <dd>${TAB_SESSION_ID} (ephemeral)</dd>
        <dt>Active surface</dt>
        <dd>${d.surface} (using ${this.host.mode})</dd>
        <dt>window.toolManager</dt>
        <dd>${tm ? 'present' : 'absent'}</dd>
        <dt>document.modelContext</dt>
        <dd>${mc ? 'present' : 'absent'}</dd>
        <dt>Chrome</dt>
        <dd>${/Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? 'n/a'}</dd>
        <dt>getTools() inputSchema type</dt>
        <dd>${d.schemaType || 'not listed yet'}</dd>
        <dt>Execution path</dt>
        <dd>${d.execMethod ?? 'no call yet'}${d.argsForm ? ` (${d.argsForm} args)` : ''}</dd>
        ${d.firstError ? html`<dt>First form rejected</dt><dd>${d.firstError}</dd>` : nothing}
        ${d.dropped.length ? html`<dt>Dropped by the page</dt><dd>${d.dropped.join('; ')}</dd>` : nothing}
        ${d.conflicts.length ? html`<dt>Name conflicts</dt><dd class="bad">${d.conflicts.join('; ')}</dd>` : nothing}
        <dt>Calls from other agents</dt>
        <dd>${this.host.mode === 'webmcp' ? `${this.host.externalCalls}` : 'n/a (in-app registry)'}</dd>
        <dt>ffmpeg.wasm</dt>
        <dd>${this.ffmpeg.firstLoadMs === null ? 'not loaded yet' : `loaded in ${this.ffmpeg.firstLoadMs} ms`}${this.ffmpeg.restarts ? `, restarted ${this.ffmpeg.restarts}×` : ''}</dd>
        <dt>Listed tools</dt>
        <dd>${this.listedToolsCount === null ? 'not listed yet' : `${this.listedToolsCount} registered`}</dd>
        <dt>Last session</dt>
        <dd>${this.live.declared} declared to Live${this.live.rejected.length ? html`, refused: ${this.live.rejected.join('; ')}` : nothing}</dd>
      </dl>
      <button @click=${() =>
        void this.host.list().then((ts) => {
          this.listedToolsCount = ts.length;
          this.tick++;
        })}>Re-list tools</button>
      <details class="schema-inspector">
        <summary><span>Registered tool schemas (${TOOLS.length})</span>${renderChevron()}</summary>
        <div class="schema-list">
          ${TOOLS.map(
            (t) => html`<details class="schema-item">
              <summary>
                <span class="schema-name"><code>${t.name}</code>${t.title ? html` <span class="schema-title">— ${t.title}</span>` : nothing}</span>
                <span class="schema-flags">
                  ${t.readOnly ? html`<span class="flag">readOnly</span>` : nothing}
                  ${t.consequential ? html`<span class="flag warn-flag">consequential</span>` : nothing}
                  ${t.untrusted ? html`<span class="flag">untrusted</span>` : nothing}
                </span>
              </summary>
              <p class="schema-desc">${t.description}</p>
              <div class="schema-label">inputSchema</div>
              <pre tabindex="0">${JSON.stringify(t.inputSchema, null, 2)}</pre>
              ${
                t.outputSchema
                  ? html`<div class="schema-label">outputSchema</div>
                      <pre tabindex="0">${JSON.stringify(t.outputSchema, null, 2)}</pre>`
                  : nothing
              }
            </details>`,
          )}
        </div>
      </details>
    </details>`;
  }

  static override styles = css`
    :host { display: flex; flex-direction: column; height: 100vh; font: 14px/20px var(--font); color: var(--on-surface); background: var(--surface); }
    [hidden] { display: none !important; }
    .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .skip-link {
      position: absolute;
      left: 8px;
      top: -48px;
      z-index: 20;
      padding: 8px 14px;
      border-radius: 999px;
      background: var(--primary);
      color: var(--on-primary);
      font-weight: 600;
      text-decoration: none;
    }
    .skip-link:focus { top: 8px; }
    header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; background: var(--surface-bright); box-shadow: var(--shadow-1); position: relative; z-index: 1; flex-wrap: wrap; }
    .brand { color: inherit; text-decoration: none; }
    h1, .brand-title { display: block; font-family: var(--font-display); font-size: 16px; line-height: 24px; font-weight: 600; margin: 0; }
    .spacer { flex: 1; }
    .badge { font-size: 12px; font-weight: 500; padding: 3px 10px; border-radius: 999px; background: var(--warn-container); color: var(--on-warn-container); text-decoration: none; transition: opacity var(--duration-fast) var(--easing-standard); }
    .badge.webmcp { background: var(--ok-container); color: var(--on-ok-container); }

    /* Luminous 0.17 tonal segmented control for header view switcher */
    header nav {
      display: inline-grid;
      grid-auto-columns: minmax(0, 1fr);
      grid-auto-flow: column;
      align-items: center;
      gap: 2px;
      padding: 3px;
      border-radius: 999px;
      background: var(--surface-dim);
    }
    header nav a {
      text-align: center;
      padding: 5px 14px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 500;
      color: var(--on-surface-variant);
      text-decoration: none;
      white-space: nowrap;
      transition: box-shadow var(--duration-fast) var(--easing-standard);
    }
    header nav a:hover { color: var(--on-surface); background: var(--state-hover); }
    header nav a[aria-current='page'] {
      background: light-dark(var(--surface-bright), var(--surface-container-highest));
      color: var(--on-surface);
      box-shadow: var(--shadow-1);
      outline: 1px solid light-dark(transparent, var(--on-surface-low));
      outline-offset: -1px;
    }

    a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible, .upload:focus-within, .empty-upload:focus-within, .upload-cta:focus-within, .transcript:focus-visible, .log:focus-visible, pre:focus-visible { outline: var(--focus); outline-offset: 2px; border-radius: var(--radius-xs); }
    button {
      font: inherit;
      padding: 6px 14px;
      border-radius: 999px;
      border: 1px solid var(--outline);
      background: var(--surface-bright);
      color: var(--on-surface);
      cursor: pointer;
      transition: transform var(--duration-fast) var(--easing-standard);
    }
    button:hover:not(:disabled) { background: var(--surface-container-high); }
    button:active:not(:disabled) { transform: scale(0.98); }
    button.primary { background: var(--primary); color: var(--on-primary); border-color: transparent; font-weight: 500; }
    button.primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--primary); }
    button.stop { background: var(--danger); color: var(--on-danger); border-color: transparent; font-weight: 500; }
    .error { margin: 0; padding: 8px 16px; background: var(--danger-container); color: var(--on-danger-container); }
    .error a { color: inherit; font-weight: 600; text-underline-offset: 2px; }
    .warn { margin: 0; padding: 8px 16px; background: var(--warn-container); color: var(--on-warn-container); }
    .key-btn { font-size: 12px; padding: 4px 12px; }
    .key-btn.has-key { background: var(--ok-container); color: var(--on-ok-container); border-color: transparent; }
    .key-btn.needs-key { background: var(--warn-container); color: var(--on-warn-container); border-color: transparent; font-weight: 500; }
    .key-panel { padding: 12px 16px; background: var(--surface-container-low); border-bottom: 1px solid var(--outline-variant); }
    .key-panel form { display: flex; flex-direction: column; gap: 8px; max-width: 760px; }
    .key-panel label { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 13px; }
    .key-meta { color: var(--on-surface-variant); font-size: 12px; }
    .key-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .key-row input { flex: 1; min-width: 200px; font: 13px/18px var(--font-mono, monospace); padding: 6px 10px; border-radius: var(--radius-s); border: 1px solid var(--outline); background: var(--surface-bright); color: var(--on-surface); }
    .key-hint { margin: 0; font-size: 12px; color: var(--on-surface-variant); }
    .key-hint a { color: var(--primary); text-underline-offset: 2px; }
    .setting-row { display: flex; flex-direction: column; gap: 4px; margin: 10px 0; }
    .setting-row select { font: inherit; padding: 6px 8px; border-radius: var(--radius-s); border: 1px solid var(--outline); background: var(--surface-bright); color: var(--on-surface); }
    .setting-note { font-size: 11px; color: var(--on-surface-variant); }
    webmcp-about { flex: 1; min-height: 0; width: 100%; }
    .diag { display: grid; grid-template-columns: auto 1fr; gap: 3px 10px; font-size: 12px; margin: 10px 0; }
    .diag dt { color: var(--on-surface-variant); }
    .diag dd { margin: 0; word-break: break-word; }
    .diag .bad { color: var(--danger); }
    main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 392px; outline: none; }
    main.about-main { display: flex; }
    .board { display: flex; flex-direction: column; min-height: 0; min-width: 0; padding: 16px; gap: 12px; }

    /* Stage with Luminous 0.18 ambient media backdrop and task glow */
    .stage {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      background: var(--surface-bright);
      border-radius: var(--radius-l);
      box-shadow: var(--shadow-1);
      padding: 16px;
      position: relative;
      overflow: hidden;
      isolation: isolate;
    }
    .stage-glow {
      position: absolute;
      width: min(560px, 85%);
      height: 220px;
      border-radius: 999px;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      filter: blur(88px);
      opacity: 0.35;
      pointer-events: none;
      z-index: 0;
      background: radial-gradient(circle, var(--surface-accent) 0%, transparent 72%);
      transition: background var(--duration-slow) var(--easing-standard), opacity var(--duration-slow) var(--easing-standard);
    }
    .stage-glow.task {
      opacity: 0.55;
      background: radial-gradient(circle, var(--accent-task) 0%, var(--surface-accent) 55%, transparent 78%);
    }
    .stage-ambient {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      filter: blur(64px) saturate(1.9) brightness(0.88);
      transform: scale(1.25);
      opacity: light-dark(0.26, 0.42);
      pointer-events: none;
      z-index: 0;
      transition: opacity var(--duration-slow) var(--easing-standard);
    }
    .stage-media {
      position: relative;
      z-index: 1;
      max-width: 100%;
      min-height: 0;
      flex: 1;
      object-fit: contain;
      border-radius: var(--radius-s);
    }
    .caption {
      position: relative;
      z-index: 1;
      margin: 10px 0 0;
      padding: 6px 14px;
      border-radius: var(--radius-m);
      background: var(--surface-bright);
      box-shadow: var(--shadow-1);
      color: var(--on-surface-variant);
      text-align: center;
      font-size: 13px;
    }
    .empty {
      position: relative;
      z-index: 1;
      padding: 10px 18px;
      border-radius: 999px;
      background: var(--surface-bright);
      color: var(--on-surface-variant);
      text-align: center;
      line-height: 1.6;
      max-width: 90%;
    }
    .empty-upload, .empty-sample {
      color: var(--primary);
      font-weight: 500;
      text-decoration: underline;
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .empty-sample {
      border: 0;
      background: transparent;
      padding: 0;
      border-radius: var(--radius-xs);
    }
    .empty-sample:hover:not(:disabled) {
      background: transparent;
      filter: brightness(0.92);
    }
    .stage-toolbar-wrap {
      position: relative;
      z-index: 2;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      margin-top: 10px;
      max-width: 100%;
    }
    .stage-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 5px 8px;
      border-radius: 999px;
      background: var(--surface-bright);
      border: 1px solid var(--outline-variant);
      box-shadow: var(--shadow-2);
    }
    .stage-toolbar button,
    .stage-toolbar .toolbar-select {
      font-size: 12px;
      line-height: 18px;
      padding: 4px 11px;
      border-radius: 999px;
      border: 1px solid var(--outline);
      background: var(--surface-container-low);
      color: var(--on-surface);
      width: auto;
    }
    .stage-toolbar button:hover:not(:disabled),
    .stage-toolbar .toolbar-select:hover:not(:disabled) {
      background: var(--surface-container-high);
    }
    .stage-toolbar button:disabled,
    .stage-toolbar .toolbar-select:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .quick-text-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 999px;
      background: var(--surface-bright);
      border: 1px solid var(--outline);
      box-shadow: var(--shadow-2);
      max-width: 100%;
    }
    .quick-text-bar input {
      width: 210px;
      max-width: 60vw;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 13px;
    }
    .quick-text-bar button {
      font-size: 12px;
      padding: 4px 12px;
    }
    .caption-prompt { margin-top: 4px; }
    .badge-ground {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 8px;
      border-radius: 999px;
      font-size: 12px;
      background: var(--ok-container);
      color: var(--on-ok-container);
    }
    .grounding-sources {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 5px;
      margin-top: 6px;
      font-size: 12px;
    }
    .sources-label {
      color: var(--on-surface-variant);
      font-weight: 500;
    }
    .source-pill {
      display: inline-block;
      max-width: 220px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 2px 9px;
      border-radius: 999px;
      background: var(--surface-container);
      border: 1px solid var(--outline-variant);
      color: var(--primary);
      text-decoration: none;
      font-size: 11px;
      font-weight: 500;
    }
    .source-pill:hover {
      background: var(--surface-container-high);
      text-decoration: underline;
    }
    .schema-inspector {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid var(--outline-variant);
    }
    .schema-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 320px;
      overflow-y: auto;
      padding-right: 2px;
    }
    .schema-item {
      background: var(--surface-bright);
      border: 1px solid var(--outline-variant);
      border-radius: var(--radius-s);
      padding: 6px 8px;
      font-size: 12px;
    }
    .schema-item > summary {
      font-weight: 500;
      gap: 6px;
      flex-wrap: wrap;
    }
    .schema-title {
      color: var(--on-surface-variant);
      font-weight: 400;
    }
    .schema-flags {
      display: inline-flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .schema-flags .flag {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--surface-container-high);
      color: var(--on-surface-variant);
    }
    .schema-flags .warn-flag {
      background: var(--warn-container);
      color: var(--on-warn-container);
    }
    .schema-desc {
      margin: 6px 0;
      color: var(--on-surface-variant);
    }
    .schema-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--on-surface-variant);
      margin-top: 6px;
    }
    .empty-upload input, .upload-cta input {
      position: absolute;
      opacity: 0;
      width: 1px;
      height: 1px;
    }
    .stage.drag-over {
      outline: 2px dashed var(--primary);
      outline-offset: -6px;
    }
    dialog.upload-prompt[open] {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      padding: 20px 24px;
      border-radius: var(--radius-l);
      background: var(--surface-bright);
      color: var(--on-surface);
      box-shadow: var(--shadow-2);
      border: 1px solid var(--outline-variant);
      text-align: center;
      max-width: 360px;
    }
    dialog.upload-prompt:modal {
      overscroll-behavior: contain;
    }
    dialog.upload-prompt::backdrop {
      overflow: hidden;
      overscroll-behavior: contain;
      background: color-mix(in srgb, var(--on-surface) 35%, transparent);
    }
    dialog.upload-prompt h1 { font-size: 16px; line-height: 22px; margin: 0; }
    dialog.upload-prompt p { margin: 0; font-weight: 500; }
    .upload-actions { display: flex; align-items: center; gap: 8px; }
    .upload-cta {
      position: relative;
      display: inline-flex;
      align-items: center;
      padding: 6px 14px;
      border-radius: 999px;
      background: var(--primary);
      color: var(--on-primary);
      font-weight: 500;
      cursor: pointer;
    }
    .upload-cta:hover { filter: brightness(1.06); }
    .busy {
      position: absolute;
      top: 12px;
      left: 12px;
      z-index: 2;
      margin: 0;
      padding: 5px 12px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--primary);
      color: var(--on-primary);
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      box-shadow: var(--shadow-1);
    }

    /* Luminous 0.17.2 Spinner */
    .spinner {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      animation: lumi-spin 1s linear infinite;
    }
    @keyframes lumi-spin {
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; }
    }

    .strip-bar { display: flex; align-items: center; gap: 8px; min-height: 32px; font-size: 13px; color: var(--on-surface-variant); }
    .count { flex: 1; }
    .confirm { display: inline-flex; align-items: center; gap: 6px; color: var(--on-surface); }
    button.quiet { border-color: transparent; background: transparent; color: var(--on-surface-variant); padding: 4px 10px; }
    button.quiet:hover { background: var(--surface-container); color: var(--on-surface); }
    button.danger { background: var(--danger); color: var(--on-danger); border-color: transparent; }
    .badge-q { display: inline-block; margin-left: 8px; padding: 1px 8px; border-radius: 999px; font-size: 12px; background: var(--surface-container-high); color: var(--on-surface-variant); }
    .badge-q.high { background: var(--primary-container); color: var(--on-primary-container); }
    button.redo { display: inline-flex; align-items: center; gap: 5px; margin-left: 8px; padding: 2px 10px; font-size: 12px; border-color: var(--primary); color: var(--primary); background: transparent; }
    button.redo:hover:not(:disabled) { background: var(--primary-container); color: var(--on-primary-container); }
    button.redo:disabled { opacity: 0.75; cursor: progress; }
    .redo-error { color: var(--danger); }
    .download { margin-right: 10px; color: var(--primary); text-decoration: none; font-weight: 500; }
    .download:hover { text-decoration: underline; }
    .toast-region { position: fixed; left: calc((100% - 392px) / 2); bottom: 132px; transform: translateX(-50%); z-index: 10; }
    @media (max-width: 800px) { .toast-region { left: 50%; bottom: 24px; } }
    .toast[popover] { inset: auto; position: fixed; left: calc((100% - 392px) / 2); bottom: 132px; transform: translateX(-50%); margin: 0; border: 0; }
    @media (max-width: 800px) { .toast[popover] { left: 50%; bottom: 24px; } }
    .toast { display: flex; align-items: center; gap: 12px; padding: 10px 12px 10px 18px; border-radius: 999px; background: var(--on-surface); color: var(--surface); box-shadow: var(--shadow-2); }
    .toast button { border: 0; background: transparent; color: var(--primary-container); font-weight: 600; }
    .toast button:hover { background: rgba(127, 127, 127, 0.2); }
    .toast button:focus-visible { outline: 3px solid var(--surface); outline-offset: 2px; }
    .toast .toast-close { color: var(--surface); padding: 4px 8px; line-height: 1; }
    .strip { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .strip board-thumbs { flex: 1; }
    .upload { flex: 0 0 auto; width: 72px; height: 72px; border-radius: var(--radius-m); display: flex; align-items: center; justify-content: center; font-size: 28px; color: var(--on-surface-variant); cursor: pointer; background: var(--surface-container); box-shadow: inset 0 0 0 1px var(--outline); transition: transform var(--duration-fast) var(--easing-standard); }
    .upload:hover { background: var(--surface-container-high); transform: translateY(-1px); }
    .upload input { position: absolute; opacity: 0; width: 1px; height: 1px; }
    aside { display: flex; flex-direction: column; min-height: 0; background: var(--surface-bright); box-shadow: var(--shadow-1); overflow-y: auto; }
    .transcript { flex: 1; min-height: 160px; overflow-y: auto; padding: 12px; }
    .transcript .turn { margin: 0 0 8px; max-width: 90%; }
    .transcript .turn.user { margin-left: auto; }
    .transcript p { margin: 0; padding: 8px 12px; border-radius: var(--radius-m); }
    .transcript .user > p, .transcript p.user { background: var(--primary-container); color: var(--on-primary-container); }
    .transcript .model > p, .transcript p.model { background: var(--surface-container); }
    .transcript-sources { justify-content: flex-start; margin-top: 4px; }
    .hint { color: var(--on-surface-variant); }
    form { padding: 0 12px 12px; }
    form input, textarea, select { width: 100%; box-sizing: border-box; font: inherit; padding: 8px 10px; border: 1px solid var(--outline); border-radius: var(--radius-s); background: var(--surface-bright); color: var(--on-surface); }

    /* Luminous 0.18 SegmentedList + vertical-flip Chevron disclosures */
    .segmented-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 0 12px 12px;
    }
    .segmented-list > details {
      background: var(--surface-container);
      border-radius: var(--radius-xs);
      padding: 10px 14px;
      border: 0;
    }
    .segmented-list > details:first-of-type {
      border-top-left-radius: var(--radius-l);
      border-top-right-radius: var(--radius-l);
    }
    .segmented-list > details:last-of-type {
      border-bottom-left-radius: var(--radius-l);
      border-bottom-right-radius: var(--radius-l);
    }
    summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
      font-weight: 600;
      user-select: none;
      border-radius: var(--radius-xs);
    }
    summary::-webkit-details-marker { display: none; }
    .chevron {
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      color: var(--on-surface-variant);
      transform: scaleY(1);
      transition: transform var(--duration-medium) var(--easing-standard);
    }
    details[open] > summary .chevron {
      transform: scaleY(-1);
    }
    details[open] > summary {
      margin-bottom: 8px;
    }
    details label { display: block; margin: 6px 0; }
    fieldset { border: 1px solid var(--outline-variant); border-radius: var(--radius-s); margin: 8px 0; }
    .log { list-style: none; margin: 4px 0 0; padding: 0; font: 12px/1.45 var(--font-mono); max-height: 260px; overflow-y: auto; }
    .log li { padding: 4px 0; border-bottom: 1px solid var(--surface-container-high); word-break: break-word; }
    .log li:last-child { border-bottom: 0; }
    .log time, .log .timing { color: var(--on-surface-variant); }
    .log .error { color: var(--danger); }
    .log .caller { padding: 1px 7px; border-radius: 999px; font-family: var(--font); font-size: 11px; font-weight: 500; background: var(--surface-container-highest); color: var(--on-surface); }
    .log .caller.external { background: var(--agents-violet); color: var(--agents-on-violet); }
    .log .dup { padding: 1px 7px; border-radius: 999px; font-family: var(--font); font-size: 11px; font-weight: 500; background: var(--warn-container); color: var(--on-warn-container); }
    .log .cancel { color: var(--on-warn-container); }
    pre { white-space: pre-wrap; font: 12px/1.4 var(--font-mono); background: var(--surface-bright); padding: 8px; border-radius: var(--radius-s); max-height: 240px; overflow: auto; }
    @media (max-width: 800px) {
      :host { height: auto; min-height: 100dvh; }
      main { grid-template-columns: 1fr; grid-template-rows: auto auto; }
      .stage { min-height: 240px; }
      aside { overflow-y: visible; }
      header nav a { padding: 5px 10px; }
    }
  `;
}
