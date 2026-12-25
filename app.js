import { Chess } from "https://cdn.jsdelivr.net/npm/chess.js@1.4.0/+esm";

const $ = (selector) => document.querySelector(selector);
const boardElement = $("#chessboard");
const homeScreen = $("#home-screen");
const gameScreen = $("#game-screen");
const loginDialog = $("#login-dialog");
const botDialog = $("#bot-dialog");
const redirectUri = window.location.origin + window.location.pathname;
const oauthScopes = ["board:play", "challenge:read", "challenge:write", "study:read"];
const tokenStorageKey = "betterlichess.accessToken";
const clientStorageKey = "betterlichess.clientId";
const pieceSetStorageKey = "betterlichess.pieceSet";
const boardThemeStorageKey = "betterlichess.boardTheme";
const pieceSets = ["maestro", "cburnett", "merida", "staunty", "alpha", "california"];
const boardThemes = ["maple", "maple2", "brown", "green", "blue", "marble"];
const themeLabels = {
  piece: { maestro: "Maestro", cburnett: "Cburnett", merida: "Merida", staunty: "Staunty", alpha: "Alpha", california: "California" },
  board: { maple: "Maple", maple2: "Maple 2 (Warm Wood)", brown: "Lichess Brown", green: "Chess.com Green", blue: "Blue / Ice", marble: "Marble" },
};
const soundBaseUrl = "https://cdn.jsdelivr.net/gh/lichess-org/lila@master/public/sound/standard/";
const soundAudio = new Map();
const pieceSymbols = {
  wk: "♔", wq: "♕", wr: "♖", wb: "♗", wn: "♘", wp: "♙",
  bk: "♚", bq: "♛", br: "♜", bb: "♝", bn: "♞", bp: "♟",
};
const files = "abcdefgh";
const failedPieceAssets = new Set();

function getStoredChoice(key, choices, fallback) {
  const saved = localStorage.getItem(key);
  const aliases = {
    "lichess-brown": "brown",
    "chesscom-green": "green",
    "blue-ice": "blue",
  };
  const migrated = key === boardThemeStorageKey ? aliases[saved] || saved : saved;
  if (migrated !== saved && choices.includes(migrated)) localStorage.setItem(key, migrated);
  if (choices.includes(migrated)) return migrated;
  return fallback;
}

function normalizePlayerColor(color) {
  if (color === "w" || color === "white") return "w";
  if (color === "b" || color === "black") return "b";
  return null;
}

function readGameStart(event) {
  const game = event.game || {};
  const opponent = game.opponent || event.opponent || {};
  const opponentName = opponent.username || opponent.name || opponent.user?.name || "";
  return {
    gameId: event.gameId || game.id,
    color: normalizePlayerColor(event.color || game.color),
    opponentName,
    metadata: {
      clock: game.clock,
      rated: game.rated,
      speed: game.speed || game.perf,
      variant: game.variant,
      initial: game.initial,
      increment: game.increment,
    },
  };
}

let accessToken = sessionStorage.getItem(tokenStorageKey);
let clientId = localStorage.getItem(clientStorageKey) || "";
let pieceSet = getStoredChoice(pieceSetStorageKey, pieceSets, "maestro");
let boardTheme = getStoredChoice(boardThemeStorageKey, boardThemes, "maple");
let accountName = "";
let accountId = "";
let accountRatings = {};
let rated = true;
let activeGame = null;
let selectedSquare = null;
let legalTargets = [];
let flipped = false;
let eventController = null;
let gameController = null;
let searchController = null;
let gameClockInterval = null;
let botWorker = null;
let botThinking = false;
let lastMove = null;
let viewedPly = null;

function setConnection(connected, label) {
  $("#connection-dot").classList.toggle("offline", !connected);
  $("#connection-label").textContent = label;
  $("#game-connection-dot").classList.toggle("offline", !connected);
  $("#game-connection-label").textContent = label;
}

function setSearchStatus(message, status = "") {
  $("#search-message").textContent = message;
  $("#search-status").classList.toggle("searching", status === "searching");
  $("#search-status").classList.toggle("error", status === "error");
}

function setGameError(message) {
  if (!activeGame) return;
  activeGame.error = message;
  updateTurnStatus();
}

function showHome() {
  homeScreen.classList.remove("hidden");
  gameScreen.classList.add("hidden");
  $("#nav-quick-pairing").classList.add("active");
  $("#nav-local-mode").classList.remove("active");
}

function setActiveNavigation(active) {
  $("#nav-quick-pairing").classList.toggle("active", active === "quick");
  $("#nav-local-mode").classList.toggle("active", active === "local");
}

function stopGameStream() {
  if (gameController) gameController.abort();
  gameController = null;
  if (gameClockInterval) window.clearInterval(gameClockInterval);
  gameClockInterval = null;
  if (botWorker) botWorker.terminate();
  botWorker = null;
  botThinking = false;
}

function stopSearch() {
  if (searchController) searchController.abort();
  searchController = null;
  $("#cancel-search").classList.add("hidden");
  document.querySelectorAll(".pair-tile").forEach((tile) => { tile.disabled = false; });
}

function stopEventStream() {
  if (eventController) eventController.abort();
  eventController = null;
}

function formatClock(milliseconds) {
  if (milliseconds == null) return "—:——";
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function currentPgn() {
  if (!activeGame) return "";
  activeGame.chess.header("Event", "Better Lichess");
  activeGame.chess.header("Site", activeGame.gameId ? `https://lichess.org/${activeGame.gameId}` : "Better Lichess");
  activeGame.chess.header("White", activeGame.whiteName || "White");
  activeGame.chess.header("Black", activeGame.blackName || "Black");
  return activeGame.chess.pgn({ maxWidth: 80, newline: "\n" });
}

function playOfficialSound(name) {
  const filenames = {
    move: "Move.mp3",
    capture: "Capture.mp3",
    check: "Check.mp3",
    notify: "GenericNotify.mp3",
  };
  const filename = filenames[name];
  if (!filename) return;
  let audio = soundAudio.get(name);
  if (!audio) {
    audio = new Audio(`${soundBaseUrl}${filename}`);
    soundAudio.set(name, audio);
  }
  audio.currentTime = 0;
  audio.play().catch((error) => console.warn(`Could not play the ${name} sound.`, error));
}

function playMoveSound(move) {
  if (activeGame?.chess.isCheck()) playOfficialSound("check");
  else if (move?.captured) playOfficialSound("capture");
  else playOfficialSound("move");
}

function gameStartSound() {
  if (!activeGame || activeGame.startSoundPlayed) return;
  activeGame.startSoundPlayed = true;
  playOfficialSound("notify");
}

function coordinatesFor(square) {
  const file = files.indexOf(square[0]);
  const rank = Number(square[1]) - 1;
  return flipped ? { x: 7 - file, y: rank } : { x: file, y: 7 - rank };
}

function squareForCoordinates(x, y) {
  return flipped ? `${files[7 - x]}${y + 1}` : `${files[x]}${8 - y}`;
}

function renderBoard() {
  if (!activeGame) return;
  boardElement.dataset.theme = boardTheme;
  const current = activeGame.chess;
  const board = current.board();
  const squares = [];
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const square = squareForCoordinates(x, y);
      const position = coordinatesFor(square);
      const piece = board[position.y][position.x];
      const isLight = (files.indexOf(square[0]) + Number(square[1])) % 2 === 1;
      const button = document.createElement("button");
      button.type = "button";
      button.className = `square ${isLight ? "light" : "dark"}`;
      button.dataset.square = square;
      button.setAttribute("role", "gridcell");
      button.setAttribute("aria-label", `${square}${piece ? ` ${piece.color === "w" ? "white" : "black"} ${piece.type}` : ""}`);
      if (selectedSquare === square) button.classList.add("selected");
      if (legalTargets.includes(square)) button.classList.add("legal");
      if (piece) {
        button.classList.add("occupied");
        const code = `${piece.color}${piece.type.toUpperCase()}`;
        const assetUrl = `https://cdn.jsdelivr.net/gh/lichess-org/lila@master/public/piece/${pieceSet}/${code}.svg`;
        const image = document.createElement("img");
        image.className = "piece piece-image";
        image.src = assetUrl;
        image.alt = "";
        image.draggable = false;
        image.addEventListener("error", () => {
          if (!failedPieceAssets.has(assetUrl)) {
            failedPieceAssets.add(assetUrl);
            console.error(`Could not load the ${pieceSet} piece asset: ${assetUrl}`);
          }
          const fallback = document.createElement("span");
          fallback.className = `piece piece-fallback ${piece.color === "w" ? "white" : "black"}`;
          fallback.textContent = pieceSymbols[`${piece.color}${piece.type}`];
          image.replaceWith(fallback);
        }, { once: true });
        button.append(image);
      }
      if (lastMove && (lastMove.from === square || lastMove.to === square)) button.classList.add("last-move");
      if (x === 7) {
        const rank = document.createElement("span");
        rank.className = "coordinate rank-coordinate";
        rank.textContent = square[1];
        button.append(rank);
      }
      if (y === 7) {
        const file = document.createElement("span");
        file.className = "coordinate file-coordinate";
        file.textContent = square[0];
        button.append(file);
      }
      button.addEventListener("click", () => handleSquareClick(square));
      squares.push(button);
    }
  }
  boardElement.replaceChildren(...squares);
  renderMoves();
  renderCapturedPieces();
  renderPlayerInfo();
  updateTurnStatus();
}

function initializeThemeCustomizer() {
  const pieceSelects = document.querySelectorAll('[data-theme-select="piece"]');
  const boardSelects = document.querySelectorAll('[data-theme-select="board"]');
  for (const select of pieceSelects) {
    for (const value of pieceSets) select.add(new Option(themeLabels.piece[value], value));
    select.value = pieceSet;
    select.addEventListener("change", () => {
      if (!pieceSets.includes(select.value)) return;
      pieceSet = select.value;
      localStorage.setItem(pieceSetStorageKey, pieceSet);
      pieceSelects.forEach((peer) => { peer.value = pieceSet; });
      if (activeGame) renderBoard();
    });
  }
  for (const select of boardSelects) {
    for (const value of boardThemes) select.add(new Option(themeLabels.board[value], value));
    select.value = boardTheme;
    select.addEventListener("change", () => {
      if (!boardThemes.includes(select.value)) return;
      boardTheme = select.value;
      localStorage.setItem(boardThemeStorageKey, boardTheme);
      boardSelects.forEach((peer) => { peer.value = boardTheme; });
      boardElement.dataset.theme = boardTheme;
    });
  }
  boardElement.dataset.theme = boardTheme;
}

function renderCapturedPieces() {
  if (!activeGame) return;
  const captures = { w: [], b: [] };
  for (const move of activeGame.chess.history({ verbose: true })) {
    if (move.captured) captures[move.color].push(`${move.color === "w" ? "b" : "w"}${move.captured.toUpperCase()}`);
  }
  for (const color of ["w", "b"]) {
    const container = color === "w" ? $("#white-captures") : $("#black-captures");
    const fragment = document.createDocumentFragment();
    for (const code of captures[color]) {
      const image = document.createElement("img");
      image.src = `https://cdn.jsdelivr.net/gh/lichess-org/lila@master/public/piece/${pieceSet}/${code}.svg`;
      image.alt = "";
      image.title = "Captured piece";
      fragment.append(image);
    }
    container.replaceChildren(fragment);
  }
}

function renderPlayerInfo() {
  if (!activeGame) return;
  const whiteName = activeGame.whiteName || "White";
  const blackName = activeGame.blackName || "Black";
  const whiteRating = activeGame.whiteRating ?? "—";
  const blackRating = activeGame.blackRating ?? "—";
  $("#info-white-name").textContent = whiteName;
  $("#info-black-name").textContent = blackName;
  $("#info-white-rating").textContent = whiteRating === "—" ? "Rating unavailable" : `${whiteRating} rating`;
  $("#info-black-rating").textContent = blackRating === "—" ? "Rating unavailable" : `${blackRating} rating`;
  const ownName = activeGame.color === "w" ? whiteName : blackName;
  const opponentName = activeGame.color === "w" ? blackName : whiteName;
  const ownRating = activeGame.color === "w" ? whiteRating : blackRating;
  const opponentRating = activeGame.color === "w" ? blackRating : whiteRating;
  $("#self-name").textContent = activeGame.kind === "lichess" ? accountName || ownName : ownName;
  $("#opponent-name").textContent = activeGame.opponentName || opponentName;
  $("#self-rating").textContent = ownRating === "—"
    ? (activeGame.kind === "lichess" ? accountRatings.rapid || "—" : "Local")
    : ownRating;
  $("#opponent-rating").textContent = opponentRating;
}

function updateGameMetadata(metadata = {}) {
  if (!activeGame) return;
  const clock = metadata.clock || {};
  const initialSeconds = clock.initial ?? metadata.initial;
  const incrementSeconds = clock.increment ?? metadata.increment;
  const timeControl = Number.isFinite(Number(initialSeconds))
    ? `${Math.round(Number(initialSeconds) / 60)}+${Number(incrementSeconds || 0)}`
    : activeGame.timeControl || "Local";
  const mode = metadata.rated === true ? "Rated" : metadata.rated === false ? "Casual" : activeGame.kind === "lichess" ? "Lichess" : "Casual";
  const variant = metadata.variant?.name || metadata.variant?.key || activeGame.variant || "Standard";
  $("#game-meta-time").textContent = timeControl;
  $("#game-meta-detail").textContent = `${mode} · ${String(variant).replace(/^./, (letter) => letter.toUpperCase())}`;
  $("#game-mode-badge").textContent = activeGame.kind === "lichess" ? (mode === "Rated" ? "RATED" : "CASUAL") : activeGame.kind === "bot" ? "BOT" : "LOCAL";
}

function renderMoves() {
  const history = activeGame.chess.history({ verbose: true });
  const moveList = $("#move-list");
  if (!history.length) {
    moveList.innerHTML = '<div class="empty-moves">Your moves will appear here.</div>';
    return;
  }
  const rows = [];
  for (let index = 0; index < history.length; index += 2) {
    const number = document.createElement("span");
    number.className = "move-number";
    number.textContent = `${Math.floor(index / 2) + 1}.`;
    rows.push(number);
    for (let side = 0; side < 2; side += 1) {
      const ply = index + side;
      if (ply >= history.length) {
        rows.push(document.createElement("span"));
        continue;
      }
      const move = history[ply];
      const button = document.createElement("button");
      button.type = "button";
      button.className = "move-cell";
      button.textContent = move.san;
      button.setAttribute("aria-label", `Move ${ply + 1}: ${move.san}`);
      if (viewedPly === ply || (viewedPly === null && ply === history.length - 1)) button.classList.add("active");
      button.addEventListener("click", () => viewPosition(ply));
      rows.push(button);
    }
  }
  moveList.replaceChildren(...rows);
  moveList.scrollTop = moveList.scrollHeight;
}

function viewPosition(ply) {
  if (!activeGame) return;
  const history = activeGame.chess.history({ verbose: true });
  if (ply === history.length - 1) {
    viewedPly = null;
    renderBoard();
    return;
  }
  const preview = new Chess();
  const initialFen = activeGame.initialFen;
  if (initialFen && initialFen !== "startpos") {
    try { preview.load(initialFen); } catch (error) { console.warn("Could not load the game's initial position.", error); }
  }
  for (let index = 0; index <= ply; index += 1) {
    const move = history[index];
    if (move) preview.move({ from: move.from, to: move.to, promotion: move.promotion });
  }
  activeGame.displayChess = preview;
  viewedPly = ply;
  renderBoardFrom(preview);
  renderMoves();
}

function renderBoardFrom(position) {
  const actual = activeGame.chess;
  activeGame.chess = position;
  renderBoard();
  activeGame.chess = actual;
  renderMoves();
  updateTurnStatus();
}

function updateTurnStatus() {
  if (!activeGame) return;
  const chess = activeGame.chess;
  const finished = chess.isGameOver() || activeGame.status !== "started";
  const status = $("#turn-status");
  const indicator = status.querySelector(".status-indicator");
  let message;
  if (activeGame.error) {
    message = activeGame.error;
  } else if (activeGame.status !== "started") {
    message = activeGame.status === "aborted" ? "Game aborted" : `Game ${activeGame.status}`;
  } else if (chess.isCheckmate()) {
    message = "Checkmate";
  } else if (chess.isDraw()) {
    message = "Draw";
  } else {
    const side = chess.turn() === "w" ? "White" : "Black";
    const isUserTurn = activeGame.kind === "lichess" ? chess.turn() === activeGame.color : true;
    message = activeGame.kind === "lichess" ? (isUserTurn ? "Your turn" : `${side} to move`) : `${side} to move`;
    if (chess.isCheck()) message += " · Check";
  }
  status.replaceChildren(indicator, document.createTextNode(message));
  status.classList.toggle("error", Boolean(activeGame.error));
  $("#takeback-button").disabled = finished || activeGame.kind !== "lichess";
  $("#draw-button").disabled = finished || activeGame.kind !== "lichess";
  $("#resign-button").disabled = finished || activeGame.kind !== "lichess";
  $("#chat-input").disabled = activeGame.kind !== "lichess" || finished;
  $("#chat-form").querySelector("button").disabled = activeGame.kind !== "lichess" || finished;
  if (finished && !activeGame.endSoundPlayed) {
    activeGame.endSoundPlayed = true;
    playOfficialSound("notify");
  }
  if (finished) {
    $("#game-title").textContent = chess.isCheckmate() ? "Checkmate" : `Game ${activeGame.status !== "started" ? activeGame.status : "over"}`;
  }
}

function handleSquareClick(square) {
  if (!activeGame || activeGame.status !== "started" || botThinking || viewedPly !== null) return;
  const chess = activeGame.chess;
  if (activeGame.kind === "lichess" && chess.turn() !== activeGame.color) return;
  const piece = chess.get(square);
  if (selectedSquare) {
    const candidate = legalTargets.includes(square);
    if (candidate) {
      const movingPiece = chess.get(selectedSquare);
      const needsPromotion = movingPiece && movingPiece.type === "p" && (square[1] === "1" || square[1] === "8");
      const promotion = needsPromotion ? (window.prompt("Promote to (q, r, b, n):", "q") || "q").toLowerCase() : undefined;
      let move;
      try { move = chess.move({ from: selectedSquare, to: square, promotion }); } catch { move = null; }
      if (move) {
        activeGame.error = "";
        lastMove = { from: move.from, to: move.to };
        selectedSquare = null;
        legalTargets = [];
        viewedPly = null;
        playMoveSound(move);
        renderBoard();
        if (activeGame.kind === "lichess") submitOnlineMove(move);
        else if (activeGame.kind === "bot" && !chess.isGameOver()) requestBotMove();
        return;
      }
    }
  }
  if (piece && (activeGame.kind !== "lichess" || piece.color === activeGame.color)) {
    selectedSquare = square;
    legalTargets = chess.moves({ square, verbose: true }).map((move) => move.to);
  } else {
    selectedSquare = null;
    legalTargets = [];
  }
  renderBoard();
}

async function apiRequest(path, options = {}) {
  if (!accessToken) throw new Error("Connect your Lichess account first.");
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${accessToken}`);
  const response = await fetch(`https://lichess.org${path}`, { ...options, headers });
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new Error(detail || `Lichess returned HTTP ${response.status}.`);
  }
  return response;
}

async function readNdjson(response, onMessage, signal) {
  if (!response.body) throw new Error("This browser does not support streaming responses.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      if (signal && signal.aborted) break;
      const { value, done } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); }
        catch (error) {
          console.warn("Ignoring an invalid NDJSON line.", error);
          continue;
        }
        onMessage(message);
      }
      if (done) break;
    }
    const finalLine = pending.trim();
    if (finalLine) {
      let message;
      try { message = JSON.parse(finalLine); }
      catch (error) { console.warn("Ignoring an invalid final NDJSON line.", error); }
      if (message) onMessage(message);
    }
  } finally {
    reader.releaseLock();
  }
}

function delay(milliseconds, signal) {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, milliseconds);
    if (signal) signal.addEventListener("abort", () => {
      window.clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

async function watchEvents() {
  if (!accessToken || eventController) return;
  eventController = new AbortController();
  const signal = eventController.signal;
  while (accessToken && !signal.aborted) {
    try {
      const response = await apiRequest("/api/stream/event", {
        headers: { Accept: "application/x-ndjson" },
        signal,
      });
      setConnection(true, "Lichess connected");
      await readNdjson(response, (event) => {
        if (event.type === "gameStart" && searchController) {
          const game = readGameStart(event);
          const search = searchController;
          searchController = null;
          search.abort();
          $("#cancel-search").classList.add("hidden");
          document.querySelectorAll(".pair-tile").forEach((tile) => { tile.disabled = false; });
          setSearchStatus("Opponent found. Opening your game…");
          startLichessGame(game.gameId, game.color, game.opponentName, game.metadata);
        } else if (event.type === "gameFinish" && activeGame && (event.game?.id || event.gameId) === activeGame.gameId) {
          activeGame.status = event.game?.status || "finished";
          renderBoard();
        }
      }, signal);
    } catch (error) {
      if (signal.aborted) break;
      console.warn("Lichess event stream disconnected; retrying.", error);
      setConnection(false, "Reconnecting…");
      await delay(2500, signal);
    }
  }
  if (eventController && eventController.signal === signal) eventController = null;
}

async function loadAccount() {
  if (!accessToken) return;
  try {
    const response = await apiRequest("/api/account");
    const account = await response.json();
    accountName = account.username || "Lichess player";
    accountId = account.id || "";
    $("#account-label").textContent = accountName;
    $("#avatar").textContent = accountName.charAt(0).toUpperCase();
    $("#welcome-name").textContent = accountName;
    $("#welcome-caption").textContent = "Ready for a game on the Lichess pool";
    const perfs = account.perfs || {};
    accountRatings = {
      rapid: perfs.rapid?.rating ?? null,
      blitz: perfs.blitz?.rating ?? null,
      classical: perfs.classical?.rating ?? null,
    };
    $("#rating-rapid").textContent = perfs.rapid?.rating ?? "—";
    $("#rating-blitz").textContent = perfs.blitz?.rating ?? "—";
    $("#rating-classical").textContent = perfs.classical?.rating ?? "—";
    $("#nav-rating-rapid").textContent = perfs.rapid?.rating ?? "—";
    $("#nav-rating-blitz").textContent = perfs.blitz?.rating ?? "—";
    $("#nav-rating-classical").textContent = perfs.classical?.rating ?? "—";
    setConnection(true, "Lichess connected");
    watchEvents();
  } catch (error) {
    console.error("Could not load the Lichess account.", error);
    setConnection(false, "Connection failed");
    setSearchStatus(`Could not load your Lichess account: ${error.message}`, "error");
  }
}

async function beginOAuth() {
  const requestedClientId = $("#client-id").value.trim();
  if (!requestedClientId) {
    $("#login-error").textContent = "Enter your registered Lichess OAuth client ID.";
    return;
  }
  if (!window.crypto?.subtle) {
    $("#login-error").textContent = "PKCE needs a secure context (HTTPS or localhost).";
    return;
  }
  clientId = requestedClientId;
  localStorage.setItem(clientStorageKey, clientId);
  const randomBytes = new Uint8Array(32);
  window.crypto.getRandomValues(randomBytes);
  const verifier = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const challengeBytes = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(challengeBytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const stateBytes = new Uint8Array(24);
  window.crypto.getRandomValues(stateBytes);
  const state = Array.from(stateBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  sessionStorage.setItem("betterlichess.pkceVerifier", verifier);
  sessionStorage.setItem("betterlichess.oauthState", state);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge_method: "S256",
    code_challenge: challenge,
    scope: oauthScopes.join(" "),
    state,
  });
  window.location.assign(`https://lichess.org/oauth?${params}`);
}

async function finishOAuth() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  if (!code) return;
  const returnedState = params.get("state");
  const expectedState = sessionStorage.getItem("betterlichess.oauthState");
  const verifier = sessionStorage.getItem("betterlichess.pkceVerifier");
  window.history.replaceState({}, document.title, redirectUri);
  sessionStorage.removeItem("betterlichess.oauthState");
  sessionStorage.removeItem("betterlichess.pkceVerifier");
  if (!returnedState || returnedState !== expectedState || !verifier) {
    setSearchStatus("Sign-in could not be verified. Please try connecting again.", "error");
    return;
  }
  const savedClientId = localStorage.getItem(clientStorageKey);
  if (!savedClientId) {
    setSearchStatus("OAuth client ID is missing. Please connect again.", "error");
    return;
  }
  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: savedClientId,
    });
    const response = await fetch("https://lichess.org/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/x-ndjson" },
      body,
    });
    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new Error(detail || `Token exchange failed (HTTP ${response.status}).`);
    }
    const tokenResponse = await response.json();
    if (!tokenResponse.access_token) throw new Error("Lichess did not return an access token.");
    accessToken = tokenResponse.access_token;
    sessionStorage.setItem(tokenStorageKey, accessToken);
    await loadAccount();
  } catch (error) {
    console.error("Lichess OAuth token exchange failed.", error);
    setSearchStatus(`Lichess sign-in failed: ${error.message}`, "error");
  }
}

async function startSearch(time, increment) {
  if (!accessToken) {
    setSearchStatus("Connect your Lichess account to search the global pool.", "error");
    loginDialog.showModal();
    return;
  }
  if (searchController) return;
  const controller = new AbortController();
  searchController = controller;
  $("#cancel-search").classList.remove("hidden");
  document.querySelectorAll(".pair-tile").forEach((tile) => { tile.disabled = true; });
  setSearchStatus("Searching Lichess pool…", "searching");
  const body = new URLSearchParams({
    rated: String(rated),
    time: String(time),
    increment: String(increment),
  });
  try {
    const response = await apiRequest("/api/board/seek", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/x-ndjson")) {
      await readNdjson(response, (event) => {
        if (event.type === "gameStart" && searchController === controller) {
          const game = readGameStart(event);
          searchController = null;
          controller.abort();
          $("#cancel-search").classList.add("hidden");
          startLichessGame(game.gameId, game.color, game.opponentName, game.metadata);
        }
      }, controller.signal);
    }
    if (searchController === controller && !controller.signal.aborted) {
      setSearchStatus("Searching Lichess pool…", "searching");
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error("Lichess pairing failed.", error);
      searchController = null;
      $("#cancel-search").classList.add("hidden");
      document.querySelectorAll(".pair-tile").forEach((tile) => { tile.disabled = false; });
      setSearchStatus(`Could not start pairing: ${error.message}`, "error");
    }
  }
}

async function cancelSearch() {
  const controller = searchController;
  stopSearch();
  setSearchStatus("Search cancelled.");
  if (controller && accessToken) {
    try {
      await apiRequest("/api/board/seek", {
        method: "DELETE",
        signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      });
    } catch (error) {
      console.warn("Could not cancel the Lichess seek on the server.", error);
    }
  }
}

function configureGame(kind, title, options = {}) {
  stopGameStream();
  selectedSquare = null;
  legalTargets = [];
  flipped = false;
  lastMove = null;
  viewedPly = null;
  activeGame = {
    kind,
    title,
    chess: new Chess(),
    initialFen: options.initialFen || "startpos",
    status: "started",
    color: normalizePlayerColor(options.color) || "w",
    colorKnown: Boolean(normalizePlayerColor(options.color)),
    opponentName: options.opponentName || "",
    whiteName: options.whiteName || (kind === "lichess" ? "White" : "You"),
    blackName: options.blackName || (kind === "bot" ? "Stockfish" : kind === "lichess" ? "Black" : "Player 2"),
    whiteRating: options.whiteRating ?? null,
    blackRating: options.blackRating ?? null,
    timeControl: options.time ? `${options.time}+${options.increment || 0}` : "Local",
    rated: options.rated ?? false,
    variant: "Standard",
    whiteTime: options.time ? options.time * 60_000 : null,
    blackTime: options.time ? options.time * 60_000 : null,
    whiteIncrement: (options.increment || 0) * 1000,
    blackIncrement: (options.increment || 0) * 1000,
    lastClockAt: Date.now(),
    gameId: options.gameId || null,
  };
  if (kind === "lichess") {
    flipped = activeGame.color === "b";
    activeGame.whiteName = options.whiteName || "Lichess opponent";
    activeGame.blackName = options.blackName || "Lichess opponent";
  }
  if (kind !== "lichess" && accountRatings.rapid != null) activeGame.whiteRating = accountRatings.rapid;
  $("#game-mode-label").textContent = kind === "lichess" ? "LICHESS LIVE GAME" : kind === "bot" ? "VS. STOCKFISH" : "PASS & PLAY";
  $("#game-title").textContent = title;
  $("#self-name").textContent = kind === "lichess" ? accountName : "You";
  $("#opponent-name").textContent = kind === "bot" ? `Stockfish · ${$("#bot-level").value}` : kind === "pass" ? "Player 2" : activeGame.color === "w" ? activeGame.blackName : activeGame.whiteName;
  $("#self-detail").textContent = kind === "lichess" ? (activeGame.color === "w" ? "White · Lichess" : "Black · Lichess") : "White";
  $("#opponent-detail").textContent = kind === "bot" ? "Powered by Stockfish" : kind === "pass" ? "Playing locally" : "Lichess player";
  $("#self-clock").textContent = formatClock(activeGame.whiteTime);
  $("#opponent-clock").textContent = formatClock(activeGame.blackTime);
  $("#chat-messages").replaceChildren();
  homeScreen.classList.add("hidden");
  gameScreen.classList.remove("hidden");
  $("#game-connection-dot").classList.toggle("offline", kind !== "lichess");
  $("#game-connection-label").textContent = kind === "lichess" ? "Lichess live" : "Local game";
  updateGameMetadata({ rated: activeGame.rated, clock: options.time ? { initial: options.time * 60, increment: options.increment || 0 } : null, variant: { name: "Standard" } });
  renderPlayerInfo();
  setActiveNavigation("game");
  renderBoard();
  gameStartSound();
  gameClockInterval = window.setInterval(tickClocks, 250);
}

function tickClocks() {
  if (!activeGame || activeGame.status !== "started") return;
  const elapsed = Date.now() - activeGame.lastClockAt;
  activeGame.lastClockAt = Date.now();
  if (activeGame.chess.turn() === "w" && activeGame.whiteTime != null) activeGame.whiteTime -= elapsed;
  if (activeGame.chess.turn() === "b" && activeGame.blackTime != null) activeGame.blackTime -= elapsed;
  const ownColor = activeGame.kind === "lichess" ? activeGame.color : "w";
  const whiteTurn = activeGame.chess.turn() === "w";
  const ownClock = ownColor === "w" ? $("#self-clock") : $("#opponent-clock");
  const otherClock = ownColor === "w" ? $("#opponent-clock") : $("#self-clock");
  ownClock.classList.toggle("active-clock", (ownColor === "w") === whiteTurn);
  otherClock.classList.toggle("active-clock", (ownColor === "w") !== whiteTurn);
  $("#self-clock").textContent = formatClock(ownColor === "w" ? activeGame.whiteTime : activeGame.blackTime);
  $("#opponent-clock").textContent = formatClock(ownColor === "w" ? activeGame.blackTime : activeGame.whiteTime);
}

async function submitOnlineMove(move) {
  if (!activeGame?.gameId) return;
  const gameId = activeGame.gameId;
  try {
    await apiRequest(`/api/board/game/${encodeURIComponent(gameId)}/move/${move.from}${move.to}${move.promotion || ""}`, { method: "POST" });
  } catch (error) {
    console.error("Could not submit the move to Lichess.", error);
    if (activeGame?.gameId === gameId) {
      activeGame.chess.undo();
      lastMove = null;
      renderBoard();
      setGameError(`Move not accepted: ${error.message}`);
    }
  }
}

async function startLichessGame(gameId, color, opponentName, metadata = {}) {
  if (!gameId) {
    setSearchStatus("Lichess started a game without an ID.", "error");
    return;
  }
  configureGame("lichess", "Live game", {
    gameId,
    color,
    opponentName,
    rated: metadata.rated,
    time: metadata.clock?.initial ? metadata.clock.initial / 60 : undefined,
    increment: metadata.clock?.increment,
  });
  const controller = new AbortController();
  gameController = controller;
  try {
    const response = await apiRequest(`/api/board/game/stream/${encodeURIComponent(gameId)}`, {
      headers: { Accept: "application/x-ndjson" },
      signal: controller.signal,
    });
    await readNdjson(response, (message) => {
      if (controller.signal.aborted || !activeGame || activeGame.gameId !== gameId) return;
      if (message.type === "gameFull") {
        const initialFen = message.initialFen && message.initialFen !== "startpos" ? message.initialFen : "startpos";
        const current = new Chess();
        if (initialFen !== "startpos") current.load(initialFen);
        const state = message.state || {};
        for (const move of (state.moves || "").split(/\s+/).filter(Boolean)) {
          current.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move.slice(4) || undefined });
        }
        activeGame.chess = current;
        activeGame.initialFen = initialFen;
        activeGame.status = state.status || "started";
        const whitePlayer = message.white?.user || message.white || {};
        const blackPlayer = message.black?.user || message.black || {};
        const whiteName = whitePlayer.name || whitePlayer.username || "White";
        const blackName = blackPlayer.name || blackPlayer.username || "Black";
        const whiteId = String(whitePlayer.id || message.white?.id || "").toLowerCase();
        const blackId = String(blackPlayer.id || message.black?.id || "").toLowerCase();
        const currentAccountId = String(accountId).toLowerCase();
        const currentAccountName = accountName.toLowerCase();
        if (!activeGame.colorKnown) {
          if (currentAccountId && whiteId === currentAccountId) activeGame.color = "w";
          else if (currentAccountId && blackId === currentAccountId) activeGame.color = "b";
          else if (currentAccountName && whiteName.toLowerCase() === currentAccountName && blackName.toLowerCase() !== currentAccountName) activeGame.color = "w";
          else if (currentAccountName && blackName.toLowerCase() === currentAccountName && whiteName.toLowerCase() !== currentAccountName) activeGame.color = "b";
        }
        activeGame.whiteName = whiteName;
        activeGame.blackName = blackName;
        activeGame.whiteRating = whitePlayer.rating ?? message.white?.rating ?? null;
        activeGame.blackRating = blackPlayer.rating ?? message.black?.rating ?? null;
        flipped = activeGame.color === "b";
        activeGame.whiteTime = state.wtime ?? activeGame.whiteTime;
        activeGame.blackTime = state.btime ?? activeGame.blackTime;
        activeGame.whiteIncrement = state.winc ?? activeGame.whiteIncrement;
        activeGame.blackIncrement = state.binc ?? activeGame.blackIncrement;
        activeGame.lastClockAt = Date.now();
        activeGame.rated = message.rated ?? activeGame.rated;
        activeGame.variant = message.variant?.name || "Standard";
        activeGame.timeControl = message.clock?.initial
          ? `${Math.round(message.clock.initial / 60)}+${message.clock.increment || 0}`
          : activeGame.timeControl;
        const playerName = activeGame.color === "w" ? whiteName : blackName;
        const streamOpponentName = activeGame.color === "w" ? blackName : whiteName;
        const displayOpponentName = activeGame.opponentName || (streamOpponentName.toLowerCase() === currentAccountName ? "Opponent" : streamOpponentName);
        $("#self-name").textContent = accountName || playerName;
        $("#opponent-name").textContent = displayOpponentName;
        $("#self-detail").textContent = activeGame.color === "w" ? "White · Lichess" : "Black · Lichess";
        $("#opponent-detail").textContent = activeGame.color === "w" ? "Black · Lichess" : "White · Lichess";
        updateGameMetadata({ rated: activeGame.rated, clock: message.clock, variant: message.variant, speed: message.speed });
        renderBoard();
      } else if (message.type === "gameState") {
        const current = activeGame.chess;
        const updated = new Chess();
        if (activeGame.initialFen !== "startpos") updated.load(activeGame.initialFen);
        for (const move of (message.moves || "").split(/\s+/).filter(Boolean)) {
          updated.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move.slice(4) || undefined });
        }
        const history = updated.history({ verbose: true });
        const latest = history[history.length - 1];
        activeGame.chess = updated;
        activeGame.status = message.status || "started";
        activeGame.whiteTime = message.wtime ?? activeGame.whiteTime;
        activeGame.blackTime = message.btime ?? activeGame.blackTime;
        activeGame.lastClockAt = Date.now();
        lastMove = latest ? { from: latest.from, to: latest.to } : null;
        if (updated.history().length > current.history().length) playMoveSound(latest);
        renderBoard();
      } else if (message.type === "chatLine" && message.room === "player") {
        if (message.username === accountName && activeGame.ownChatEchoes?.includes(message.text)) {
          activeGame.ownChatEchoes.splice(activeGame.ownChatEchoes.indexOf(message.text), 1);
        } else {
          appendChat(message.username || "Opponent", message.text || "");
        }
      }
    }, controller.signal);
    if (!controller.signal.aborted && activeGame?.gameId === gameId && activeGame.status === "started") {
      setGameError("Lichess game stream ended.");
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error("Lichess game stream failed.", error);
      setGameError(`Game stream failed: ${error.message}`);
    }
  }
}

function startPassAndPlay() {
  configureGame("pass", "Pass & Play");
}

function startBotGame() {
  const level = Number($("#bot-level").value);
  configureGame("bot", "Play vs. Stockfish", { whiteName: "You", blackName: `Stockfish · ${level}` });
  createStockfishWorker(level);
}

function createStockfishWorker(level) {
  const engineUrl = "https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/stockfish-nnue-16-single.js";
  const wasmUrl = "https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/stockfish-nnue-16-single.wasm";
  const script = `importScripts("${engineUrl}");`;
  const blobUrl = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
  try {
    botWorker = new Worker(`${blobUrl}#${encodeURIComponent(wasmUrl)}`);
  } catch (error) {
    URL.revokeObjectURL(blobUrl);
    console.error("Could not start Stockfish.", error);
    setGameError(`Stockfish could not start: ${error.message}`);
    return;
  }
  URL.revokeObjectURL(blobUrl);
  botWorker.onmessage = (event) => {
    const line = typeof event.data === "string" ? event.data : "";
    if (!line.startsWith("bestmove ") || !activeGame || activeGame.kind !== "bot") return;
    const moveText = line.split(/\s+/)[1];
    if (!moveText || moveText === "(none)") {
      botThinking = false;
      updateTurnStatus();
      return;
    }
    const move = activeGame.chess.move({
      from: moveText.slice(0, 2),
      to: moveText.slice(2, 4),
      promotion: moveText.slice(4) || undefined,
    });
    botThinking = false;
    if (move) {
      lastMove = { from: move.from, to: move.to };
      playMoveSound(move);
      renderBoard();
    }
  };
  botWorker.onerror = (error) => {
    botThinking = false;
    console.error("Stockfish worker error.", error);
    setGameError("Stockfish failed to load. Check your connection and try again.");
  };
  botWorker.postMessage("uci");
  botWorker.postMessage("setoption name UCI_LimitStrength value true");
  botWorker.postMessage(`setoption name UCI_Elo value ${level}`);
  botWorker.postMessage(`setoption name Skill Level value ${Math.round((level - 800) / 80)}`);
  botWorker.postMessage("isready");
}

function requestBotMove() {
  if (!botWorker || botThinking || !activeGame || activeGame.kind !== "bot") return;
  botThinking = true;
  updateTurnStatus();
  botWorker.postMessage(`position fen ${activeGame.chess.fen()}`);
  botWorker.postMessage("go movetime 700");
}

async function submitGameAction(action) {
  if (!activeGame?.gameId) return;
  try {
    await apiRequest(`/api/board/game/${encodeURIComponent(activeGame.gameId)}/${action}`, { method: "POST" });
  } catch (error) {
    console.error(`Could not submit ${action} to Lichess.`, error);
    setGameError(`Could not ${action}: ${error.message}`);
  }
}

function appendChat(name, text, ownMessage = false) {
  const message = document.createElement("div");
  message.className = "chat-message";
  const author = document.createElement("strong");
  author.textContent = `${name}: `;
  message.append(author, document.createTextNode(text));
  if (ownMessage) message.classList.add("own-message");
  $("#chat-messages").append(message);
  $("#chat-messages").scrollTop = $("#chat-messages").scrollHeight;
}

async function sendChat(event) {
  event.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text || !activeGame?.gameId) return;
  input.value = "";
  activeGame.ownChatEchoes = activeGame.ownChatEchoes || [];
  activeGame.ownChatEchoes.push(text);
  try {
    const body = new URLSearchParams({ room: "player", text });
    await apiRequest(`/api/board/game/${encodeURIComponent(activeGame.gameId)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    appendChat(accountName || "You", text, true);
  } catch (error) {
    const echoIndex = activeGame?.ownChatEchoes?.indexOf(text) ?? -1;
    if (echoIndex >= 0) activeGame.ownChatEchoes.splice(echoIndex, 1);
    console.error("Could not send Lichess chat message.", error);
    setGameError(`Could not send chat: ${error.message}`);
  }
}

function analyzeOnLichess() {
  if (!activeGame) return;
  if (activeGame.gameId) {
    window.open(`https://lichess.org/${encodeURIComponent(activeGame.gameId)}`, "_blank", "noopener,noreferrer");
    return;
  }
  const form = document.createElement("form");
  form.method = "post";
  form.action = "https://lichess.org/import";
  form.target = "_blank";
  form.rel = "noopener noreferrer";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "pgn";
  input.value = currentPgn();
  form.append(input);
  document.body.append(form);
  form.submit();
  form.remove();
}

function openAccountDialog() {
  $("#client-id").value = clientId;
  $("#redirect-preview").textContent = redirectUri;
  $("#login-error").textContent = "";
  $("#disconnect-button").classList.toggle("hidden", !accessToken);
  $("#login-start").textContent = accessToken ? "Connect a different account ↗" : "Continue with Lichess ↗";
  loginDialog.showModal();
}

$("#account-button").addEventListener("click", openAccountDialog);
$("#login-start").addEventListener("click", beginOAuth);
$("#disconnect-button").addEventListener("click", () => {
  accessToken = null;
  sessionStorage.removeItem(tokenStorageKey);
  stopEventStream();
  if (searchController) stopSearch();
  if (activeGame?.kind === "lichess") {
    stopGameStream();
    activeGame = null;
    showHome();
  }
  accountName = "";
  accountId = "";
  $("#account-label").textContent = "Connect Lichess";
  $("#avatar").textContent = "♞";
  $("#welcome-name").textContent = "Make yourself at home";
  $("#welcome-caption").textContent = "Sign in to play rated games on Lichess";
  $("#rating-rapid").textContent = "—";
  $("#rating-blitz").textContent = "—";
  $("#rating-classical").textContent = "—";
  $("#nav-rating-rapid").textContent = "—";
  $("#nav-rating-blitz").textContent = "—";
  $("#nav-rating-classical").textContent = "—";
  accountRatings = {};
  setConnection(false, "Offline mode");
  setSearchStatus("Connect your Lichess account to find a game.");
  loginDialog.close();
});

$("#rated-toggle").addEventListener("click", (event) => {
  rated = !rated;
  event.currentTarget.setAttribute("aria-checked", String(rated));
  $("#rated-label").classList.toggle("active", rated);
  $("#casual-label").classList.toggle("active", !rated);
});
document.querySelectorAll(".pair-tile").forEach((tile) => {
  tile.addEventListener("click", () => startSearch(Number(tile.dataset.time), Number(tile.dataset.increment)));
});
$("#cancel-search").addEventListener("click", cancelSearch);
$("#pass-button").addEventListener("click", startPassAndPlay);
$("#bot-button").addEventListener("click", () => botDialog.showModal());
$("#bot-level").addEventListener("input", (event) => { $("#bot-level-value").textContent = event.currentTarget.value; });
$("#start-bot-button").addEventListener("click", () => {
  botDialog.close();
  startBotGame();
});
$("#nav-quick-pairing").addEventListener("click", () => {
  if (!gameScreen.classList.contains("hidden")) {
    stopGameStream();
    activeGame = null;
  }
  showHome();
  $("#pairing-panel").scrollIntoView({ behavior: "smooth", block: "center" });
});
$("#nav-local-mode").addEventListener("click", () => {
  if (!gameScreen.classList.contains("hidden")) {
    stopGameStream();
    activeGame = null;
  }
  showHome();
  setActiveNavigation("local");
  $("#local-panel").scrollIntoView({ behavior: "smooth", block: "center" });
});
$("#theme-customizer-button").addEventListener("click", () => {
  const target = gameScreen.classList.contains("hidden") ? $("#home-theme-customizer") : $("#game-theme-customizer");
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.querySelector("select")?.focus({ preventScroll: true });
});
$("#theme-customizer-open").addEventListener("click", () => {
  $("#piece-set-select").focus();
});
$("#flip-button").addEventListener("click", () => {
  flipped = !flipped;
  renderBoard();
});
$("#first-move-button").addEventListener("click", () => viewPosition(-1));
$("#prev-move-button").addEventListener("click", () => {
  if (!activeGame) return;
  const historyLength = activeGame.chess.history().length;
  const currentPly = viewedPly === null ? historyLength - 1 : viewedPly;
  viewPosition(Math.max(-1, currentPly - 1));
});
$("#next-move-button").addEventListener("click", () => {
  if (!activeGame || viewedPly === null) return;
  viewPosition(Math.min(activeGame.chess.history().length - 1, viewedPly + 1));
});
$("#last-move-button").addEventListener("click", () => {
  if (!activeGame) return;
  viewPosition(activeGame.chess.history().length - 1);
});
$("#back-button").addEventListener("click", () => {
  stopGameStream();
  activeGame = null;
  showHome();
});
$("#new-game-button").addEventListener("click", () => {
  if (activeGame?.kind === "bot") startBotGame();
  else if (activeGame?.kind === "pass") startPassAndPlay();
  else {
    stopGameStream();
    activeGame = null;
    showHome();
  }
});
$("#draw-button").addEventListener("click", () => submitGameAction("draw/yes"));
$("#takeback-button").addEventListener("click", () => submitGameAction("takeback/yes"));
$("#resign-button").addEventListener("click", () => {
  if (window.confirm("Resign this game?")) submitGameAction("resign");
});
$("#chat-form").addEventListener("submit", sendChat);
$("#lichess-analysis").addEventListener("click", analyzeOnLichess);
$("#chesscom-analysis").addEventListener("click", () => {
  if (!activeGame) return;
  window.open(`https://www.chess.com/analysis?pgn=${encodeURIComponent(currentPgn())}`, "_blank", "noopener,noreferrer");
});
window.addEventListener("beforeunload", () => {
  stopEventStream();
  stopSearch();
  stopGameStream();
});

$("#client-id").value = clientId;
$("#redirect-preview").textContent = redirectUri;
$("#bot-level-value").textContent = $("#bot-level").value;
initializeThemeCustomizer();
if (accessToken) loadAccount();
finishOAuth();
