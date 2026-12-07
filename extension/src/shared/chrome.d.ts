// Minimal, hand-written subset of the Chrome extension API surface this
// extension uses. Keeping it local avoids a dependency and keeps every
// declared API visible in review: if an API is not declared here, the
// extension cannot call it.

declare namespace chrome {
  namespace runtime {
    interface Port {
      name: string;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: {
        addListener(listener: (message: unknown) => void): void;
      };
      onDisconnect: {
        addListener(listener: (port: Port) => void): void;
      };
    }

    interface InstalledDetails {
      reason: string;
    }

    const id: string;
    const lastError: { message?: string } | undefined;
    function connectNative(application: string): Port;
    function getURL(path: string): string;
    function getManifest(): { version: string };
    const onInstalled: { addListener(listener: (details: InstalledDetails) => void): void };
    const onStartup: { addListener(listener: () => void): void };
    function openOptionsPage(): Promise<void>;

    /** Returns `true` when the response is sent asynchronously. */
    type MessageListener = (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => boolean | void;
    const onMessage: { addListener(listener: MessageListener): void };
    const onMessageExternal: { addListener(listener: MessageListener): void };
    function sendMessage(message: unknown): Promise<unknown>;
  }

  namespace downloads {
    type DangerType = string;
    type State = 'in_progress' | 'interrupted' | 'complete';
    type InterruptReason = string;

    interface DownloadItem {
      id: number;
      url: string;
      finalUrl?: string;
      referrer?: string;
      mime?: string;
      filename: string;
      incognito: boolean;
      danger?: DangerType;
      state: State;
      paused: boolean;
      bytesReceived?: number;
      totalBytes?: number;
      error?: InterruptReason;
      byExtensionId?: string;
      startTime: string;
    }

    interface DownloadDelta {
      id: number;
      state?: { previous?: State; current?: State };
      paused?: { previous: boolean; current: boolean };
      filename?: { previous?: string; current?: string };
      danger?: { previous?: DangerType; current?: DangerType };
      error?: { current?: InterruptReason };
    }

    interface Query {
      id?: number;
      limit?: number;
      state?: State;
      paused?: boolean;
      orderBy?: string[];
      exists?: boolean;
    }

    function search(query: Query): Promise<DownloadItem[]>;
    function pause(id: number): Promise<void>;
    function resume(id: number): Promise<void>;
    function cancel(id: number): Promise<void>;
    function erase(query: Query): Promise<number[]>;
    function open(id: number): Promise<void>;
    function show(id: number): Promise<void>;
    function download(options: { url: string; filename?: string }): Promise<number>;
    const onCreated: { addListener(listener: (item: DownloadItem) => void): void };
    const onChanged: { addListener(listener: (delta: DownloadDelta) => void): void };
  }

  namespace storage {
    interface StorageArea {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea;
    const onChanged: { addListener(listener: (changes: Record<string, unknown>, area: string) => void): void };
  }

  namespace contextMenus {
    interface CreateProperties {
      id?: string;
      title?: string;
      contexts?: string[];
      targetUrlPatterns?: string[];
      documentUrlPatterns?: string[];
    }
    interface OnClickData {
      menuItemId: string;
      linkUrl?: string;
      pageUrl?: string;
    }
    function create(properties: CreateProperties): string | number;
    function removeAll(): Promise<void>;
    const onClicked: { addListener(listener: (info: OnClickData, tab?: unknown) => void): void };
  }

  namespace notifications {
    interface CreateOptions {
      type: 'basic' | 'progress';
      title: string;
      message: string;
      iconUrl?: string;
      requireInteraction?: boolean;
    }
    function create(options: CreateOptions, callback?: (id: string) => void): Promise<string>;
  }

  namespace permissions {
    interface Permissions {
      permissions?: string[];
      origins?: string[];
    }
    function request(permissions: Permissions): Promise<boolean>;
    function contains(permissions: Permissions): Promise<boolean>;
    function remove(permissions: Permissions): Promise<boolean>;
  }

  namespace cookies {
    interface Cookie {
      name: string;
      value: string;
      domain: string;
      path: string;
      secure: boolean;
      session: boolean;
      expirationDate?: number;
    }
    function getAll(details: { url: string }): Promise<Cookie[]>;
  }

  namespace webRequest {
    interface RequestFilter {
      urls: string[];
      types?: string[];
    }

    interface RequestDetails {
      requestId: string;
      url: string;
      method: string;
      type: string;
      initiator?: string;
      tabId: number;
      timeStamp: number;
    }

    const onBeforeRequest: {
      addListener(
        listener: (details: RequestDetails) => void,
        filter: RequestFilter,
        extraInfoSpec?: string[],
      ): void;
      removeListener(listener: (details: RequestDetails) => void): void;
    };
  }

  namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  }
}
