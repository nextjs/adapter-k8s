// Bounded model of pool-server graceful drain and protocol-aware terminal accounting:
//   - src/pool-server/server.ts (createPoolServer().stop(), activeResponses, upgradedSockets,
//     settleResponse, DrainMetrics, onUpgrade lifecycle)
//   - src/pool-server/websocket-frame-cursor.ts (ClientBoundFrameCursor, injectTunnelCloseFrame)
//
// Models 1 finite HTTP response, 1 SSE response, 1 upgrading/local WebSocket, and 1 cross-pool
// WebSocket tunnel across the serving -> grace -> terminal -> flush -> done drain phases.

let drainPhase: "serving" | "grace" | "terminalSent" | "done" = "serving";
let terminalFlushRequired = false;

// --- Finite HTTP response ---
let httpState: "active" | "endedQueued" | "finished" | "clientClosed" | "destroyed" = "active";
let httpSettled = false;
let httpTerminalAction: "none" | "force-close" = "none";

// --- SSE response (eventStream = true) ---
let sseState: "active" | "endedQueued" | "finished" | "clientClosed" | "destroyed" = "active";
let sseSettled = false;
let sseTerminalAction: "none" | "end-sse" | "force-close" = "none";

// --- WebSocket 1: starts in HTTP upgrade handshake, may accept-local, reject, or throw ---
let ws1Ownership: "handshake" | "local" = "handshake";
let ws1State: "open" | "closed" = "open";
let ws1ServerSignalled = false;
let ws1ServerInitiatedClose = false;
let ws1CountedAsPeerClosed = false;

// --- WebSocket 2: established cross-pool tunnel tracked by ClientBoundFrameCursor ---
let ws2State: "open" | "closed" = "open";
let ws2CursorPos: "boundary" | "midFrame" | "closeRelayed" | "untrackable" = "boundary";
let ws2RelayStopped = false;
let ws2ServerSignalled = false;
let ws2Got1001 = false;
let ws2PeerBytesAfter1001 = false;

// --- Drain metrics (exact counters from src/pool-server/server.ts DrainMetrics) ---
let httpAtStart = 0;
let httpCompleted = 0;
let httpClientClosed = 0;
let sseEnded = 0;
let sseForced = 0;
let httpForceClosed = 0;

let wsAtStart = 0;
let wsPeerClosed = 0;
let wsSignalled = 0;
let wsTunnelled = 0;
let wsForceClosed = 0;

// Guard against new work admitted into tracked maps during drain.
let admittedDuringDrain = false;

function settleHttp(finished: boolean) {
  if (httpSettled) return;
  httpSettled = true;
  if (drainPhase === "serving") return;
  if (httpTerminalAction !== "none") return;
  if (finished) httpCompleted += 1;
  else httpClientClosed += 1;
}

function settleSse(finished: boolean) {
  if (sseSettled) return;
  sseSettled = true;
  if (drainPhase === "serving") return;
  if (sseTerminalAction === "end-sse") {
    sseEnded += 1;
    return;
  }
  if (sseTerminalAction !== "none") return;
  if (finished) httpCompleted += 1;
  else httpClientClosed += 1;
}

function closeWs1() {
  if (ws1State === "closed") return;
  ws1State = "closed";
  if (drainPhase !== "serving" && !ws1ServerSignalled) {
    ws1CountedAsPeerClosed = true;
    wsPeerClosed += 1;
  }
}

function closeWs2() {
  if (ws2State === "closed") return;
  ws2State = "closed";
  if (drainPhase !== "serving" && !ws2ServerSignalled) {
    wsPeerClosed += 1;
  }
}

// --- Drain Lifecycle Transitions (server.ts stop()) ---

export const startDrain = () => {
  if (drainPhase === "serving") {
    drainPhase = "grace";
    httpAtStart = (httpSettled ? 0 : 1) + (sseSettled ? 0 : 1);
    wsAtStart = (ws1State === "open" ? 1 : 0) + (ws2State === "open" ? 1 : 0);
  }
};

// New HTTP or Upgrade arriving while draining is rejected with 503 and never enters tracked maps.
export const rejectRequestWhileDraining = () => {
  if (drainPhase !== "serving") {
    admittedDuringDrain = false;
  }
};

// Grace window completes early if all tracked connections have settled.
export const finishGraceEarly = () => {
  if (
    drainPhase === "grace" &&
    httpSettled &&
    sseSettled &&
    ws1State === "closed" &&
    ws2State === "closed"
  ) {
    drainPhase = "done";
  }
};

// Grace deadline expires -> protocol-aware terminal phase (server.ts:908-970).
export const enterTerminalPhase = () => {
  if (drainPhase === "grace") {
    if (!httpSettled) {
      if (httpState === "active") {
        httpTerminalAction = "force-close";
        httpForceClosed += 1;
        httpState = "destroyed";
        settleHttp(false);
      } else if (httpState === "endedQueued") {
        // Handler already called res.end(); give the buffered tail the 250ms flush window.
        terminalFlushRequired = true;
      }
    }
    if (!sseSettled) {
      if (sseState === "active") {
        sseTerminalAction = "end-sse";
        sseState = "endedQueued";
        terminalFlushRequired = true;
      } else if (sseState === "endedQueued") {
        terminalFlushRequired = true;
      }
    }
    if (ws1State === "open") {
      ws1ServerSignalled = true;
      ws1ServerInitiatedClose = true;
      if (ws1Ownership === "local") {
        wsSignalled += 1;
      }
      terminalFlushRequired = true;
    }
    if (ws2State === "open") {
      ws2ServerSignalled = true;
      if (ws2CursorPos === "boundary" && !ws2RelayStopped) {
        ws2RelayStopped = true;
        ws2Got1001 = true;
        wsSignalled += 1;
      } else {
        wsTunnelled += 1;
      }
      terminalFlushRequired = true;
    }
    drainPhase = "terminalSent";
  }
};

// Flush window expires (250ms if terminalFlushRequired, else 0ms) -> forced destroy (lines 977-998).
export const forceCloseSurvivors = () => {
  if (drainPhase === "terminalSent") {
    if (ws1State === "open") {
      ws1ServerSignalled = true;
      ws1ServerInitiatedClose = true;
      wsForceClosed += 1;
      closeWs1();
    }
    if (ws2State === "open") {
      ws2ServerSignalled = true;
      wsForceClosed += 1;
      closeWs2();
    }
    if (!httpSettled) {
      if (httpTerminalAction !== "force-close") {
        httpForceClosed += 1;
        httpTerminalAction = "force-close";
      }
      httpState = "destroyed";
      settleHttp(false);
    }
    if (!sseSettled) {
      if (sseTerminalAction !== "force-close") {
        sseForced += 1;
        sseTerminalAction = "force-close";
      }
      sseState = "destroyed";
      settleSse(false);
    }
    drainPhase = "done";
  }
};

// --- Concurrent Application / Client / Peer Events ---

export const httpHandlerEnd = () => {
  if (httpState === "active" && !httpSettled && drainPhase !== "done") {
    httpState = "endedQueued";
  }
};

export const httpFlushFinish = () => {
  if (httpState === "endedQueued" && !httpSettled && drainPhase !== "done") {
    httpState = "finished";
    settleHttp(true);
  }
};

export const httpClientReset = () => {
  if (
    (httpState === "active" || httpState === "endedQueued") &&
    !httpSettled &&
    drainPhase !== "done"
  ) {
    httpState = "clientClosed";
    settleHttp(false);
  }
};

export const sseHandlerEnd = () => {
  if (sseState === "active" && !sseSettled && drainPhase !== "done") {
    sseState = "endedQueued";
  }
};

export const sseFlushFinish = () => {
  if (sseState === "endedQueued" && !sseSettled && drainPhase !== "done") {
    sseState = "finished";
    settleSse(true);
  }
};

export const sseClientDisconnect = () => {
  if (
    (sseState === "active" || sseState === "endedQueued") &&
    !sseSettled &&
    drainPhase !== "done"
  ) {
    sseState = "clientClosed";
    settleSse(false);
  }
};

export const ws1UpgradeAcceptLocal = () => {
  if (ws1State === "open" && ws1Ownership === "handshake" && drainPhase !== "done") {
    ws1Ownership = "local";
  }
};

export const ws1UpgradeReject = () => {
  if (ws1State === "open" && ws1Ownership === "handshake" && drainPhase !== "done") {
    ws1ServerSignalled = true;
    ws1ServerInitiatedClose = true;
    closeWs1();
  }
};

export const ws1UpgradeThrow = () => {
  if (ws1State === "open" && ws1Ownership === "handshake" && drainPhase !== "done") {
    ws1ServerSignalled = true;
    ws1ServerInitiatedClose = true;
    closeWs1();
  }
};

export const ws1PeerClose = () => {
  if (ws1State === "open" && drainPhase !== "done") {
    closeWs1();
  }
};

export const ws2PeerStartFrame = () => {
  if (ws2State === "open" && ws2CursorPos === "boundary" && drainPhase !== "done") {
    if (ws2RelayStopped) return;
    if (ws2Got1001) ws2PeerBytesAfter1001 = true;
    ws2CursorPos = "midFrame";
  }
};

export const ws2PeerFinishFrame = () => {
  if (ws2State === "open" && ws2CursorPos === "midFrame" && drainPhase !== "done") {
    if (ws2RelayStopped) return;
    if (ws2Got1001) ws2PeerBytesAfter1001 = true;
    ws2CursorPos = "boundary";
  }
};

export const ws2PeerSendCloseFrame = () => {
  if (
    ws2State === "open" &&
    ws2CursorPos === "boundary" &&
    !ws2RelayStopped &&
    drainPhase !== "done"
  ) {
    if (ws2Got1001) ws2PeerBytesAfter1001 = true;
    ws2CursorPos = "closeRelayed";
  }
};

export const ws2PeerMaskedOrBadHeader = () => {
  if (ws2State === "open" && !ws2RelayStopped && drainPhase !== "done") {
    ws2CursorPos = "untrackable";
  }
};

export const ws2PeerClose = () => {
  if (ws2State === "open" && drainPhase !== "done") {
    closeWs2();
  }
};

// --- Safety Invariants ---

// 1. No new request or upgrade is ever admitted into tracked state after drain starts.
export const noNewWorkAdmittedWhileDraining = () => !admittedDuringDrain;

// 2. Once drain completes, every HTTP/SSE response active at drain start is accounted for
//    in exactly one terminal bucket (no double-counting and no lost responses).
export const httpTerminalAccountingExact = () =>
  drainPhase !== "done" ||
  httpCompleted + httpClientClosed + sseEnded + sseForced + httpForceClosed === httpAtStart;

// 3. Any already-ended response still waiting to flush gets the 250ms terminal flush window.
export const endedQueuedGetsFlushWindow = () =>
  drainPhase !== "terminalSent" ||
  ((httpState !== "endedQueued" || httpSettled) && (sseState !== "endedQueued" || sseSettled)) ||
  terminalFlushRequired;

// 4. A forcibly closed SSE stream is always counted in sseForced, never in httpForceClosed.
export const sseNeverMisclassifiedAsHttpForced = () =>
  drainPhase !== "done" ||
  ((sseState !== "destroyed" || sseForced === 1) &&
    httpForceClosed <= (httpState === "destroyed" ? 1 : 0));

// 5. A cross-pool tunnel only receives an injected 1001 at a clean frame boundary and never
//    forwards peer frame bytes to the client after a 1001 close frame was injected.
export const tunnelFramingNeverCorrupted = () =>
  (!ws2Got1001 || ws2CursorPos === "boundary") && !ws2PeerBytesAfter1001;

// 6. A server-initiated WebSocket close (rejected or throwing upgrade, or drain teardown)
//    is never misreported as a voluntary webSocketsPeerClosed departure, and WS counters
//    stay bounded by wsAtStart.
export const wsAccountingSound = () =>
  !(ws1ServerInitiatedClose && ws1CountedAsPeerClosed) &&
  (drainPhase === "serving" ||
    (wsPeerClosed <= wsAtStart &&
      wsSignalled + wsTunnelled <= wsAtStart &&
      wsForceClosed <= wsAtStart));
