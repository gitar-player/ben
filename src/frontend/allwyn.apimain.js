/**
 * Wiring for allwyn-api.html: file -> board -> DealRunner -> GameState -> render.
 *
 * allwyn.main.js wires a websocket to the gameserver. This page has no
 * gameserver: it reads a deal from a .pbn or .lin file and has BEN bid and play
 * through the REST API in gameapi.py (see README-api.md and
 * WEBSITE-INTEGRATION.md) - all four seats, or all but the one you choose to
 * play. The renderer and GameState are the websocket UI's, unchanged;
 * DealRunner speaks their message format.
 */

import { Card, parseContract, contractOutcome, scoreLine } from './allwyn.model.js';
import { GameState } from './allwyn.state.js';
import { collectDom, render, appendCall, appendSuitText, suitClass } from './allwyn.render.js';
import { initTheme } from './allwyn.theme.js';
import {
    tableResult, scorecardRow, weThey, totals, toCsv, contractText, outcomeText, boardLines,
} from './allwyn.scorecard.js';
import { parseDealFile, groupTables } from './allwyn.dealfile.js';
import {
    BenApi, DealRunner, reviewDecisions, playBenVersion, compareResults, contractString, matchpoints,
    normaliseCall, isLegalCall,
} from './allwyn.api.js';

const SEAT_NAMES = ['North', 'East', 'South', 'West'];
const SUIT_PIPS = { S: '♠', H: '♥', D: '♦', C: '♣' };
const API_KEY = 'allwyn.apiBase';
// The API request log under the table. Requests are always recorded; this
// only says whether the panel is shown. ?debug=true / ?debug=false in the URL
// decides it; otherwise the header's Debug button does, remembered here.
const DEBUG_KEY = 'allwyn.apiDebug';
const DEBUG_MAX_ENTRIES = 500;
const SEAT_KEY = 'allwyn.apiSeat';
const TRICK_PAUSE_MS = 1200;

const $ = (sel) => document.querySelector(sel);
const dom = collectDom();
const ui = {
    file: $('#deal-file'),
    board: $('#board-select'),
    api: $('#api-base'),
    tournament: $('#tournament'),
    seat: $('#human-seat'),
    pace: $('#pace'),
    play: $('#play-button'),
    step: $('#step-button'),
    restart: $('#restart-button'),
    progress: $('#progress'),
    compare: $('#compare'),
    resultCompare: $('#result-compare'),
    resultYouLabel: $('#result-you-label'),
    resultOthers: $('#result-others'),
    resultOthersBody: $('#result-others-body'),
    compareRecorded: $('#compare-recorded'),
    roomField: $('#room-field'),
    room: $('#room-select'),
    compareBen: $('#compare-ben'),
    compareBenStart: $('#compare-ben-start'),
    resultShowCompare: $('#result-show-compare'),
    compareStatus: $('#compare-status'),
    compareResult: $('#compare-result'),
    compareDecisions: $('#compare-decisions'),
    log: $('#play-log'),
    logList: $('#play-log-list'),
};

// humanSeats is set from the "You play" box each time a board is loaded.
const state = new GameState({
    humanSeats: [false, false, false, false],
    noHuman: true,
    allVisible: true,
    autoplay: false,
    timeoutSeconds: 0,
});
// Choice, beside Hint: the calls open to you and what each would mean.
state.biddingExtras = ['Choice'];
state.connection = { status: 'idle', detail: 'Choose a .pbn or .lin file, pick a board, then Play hand.' };
state.subscribe(() => render(state, dom));

/**
 * Which hands are on show. GameState's own rule is written for the
 * gameserver, which never sends the hands a player may not see; here the
 * browser holds all four, so the rule has to be strict: with nobody playing,
 * every hand; otherwise your own, any hand you are playing the cards of
 * (partner's, when you declare for them), dummy once the lead is made, and
 * the lot when the deal is over.
 */
state.updateRevealed = () => {
    const human = humanSeat();
    if (human < 0 || !runner || runner.done) {
        state.revealed = new Set([0, 1, 2, 3]);
        return;
    }
    const shown = new Set([human, ...runner.humanCardSeats]);
    if (state.deal?.dummy !== undefined) shown.add(state.deal.dummy);
    state.revealed = shown;
};

/**
 * Name tags for the felt, from the players the file names: BBO's robots
 * (~~M...) shown as "Robot", the full name on hover. The seat you play is
 * marked, and called "You" when the file has no name for it.
 */
function playerTags(board, human) {
    return [0, 1, 2, 3].map((seat) => {
        const name = board.players?.[seat] ?? null;
        const you = seat === human;
        if (!name) return you ? { text: 'You', you } : null;
        const shown = /^~~/.test(name) ? 'Robot' : name;
        return {
            text: you ? `${shown} (you)` : shown,
            title: `${SEAT_NAMES[seat]}: ${name}${you ? ' - you' : ''}`,
            you,
        };
    });
}

/** The seat index you play, or -1 for none. */
function humanSeat() {
    return 'NESW'.indexOf(ui.seat.value || '-');
}

// Boards as grouped from the file: a team match's open and closed rooms of
// a board are one entry, with a table each (see groupTables).
let boards = [];
let currentGroup = null;      // the board being played, with all its tables
let preferredRoom = '';       // the room last picked, kept from board to board
let fileName = '';            // the deal file loaded, whose scorecard is shown
let runner = null;
let running = false;          // playing continuously, as opposed to stepping
let driving = false;          // drive() is running, perhaps paused between steps
let generation = 0;           // bumped on restart, so a stale request is ignored
let dealEndHandled = false;   // the end-of-deal comparisons have been set up for this deal
let benStarted = false;       // the comparison with BEN has been started for this deal

initTheme($('#theme-toggle'));
initPanelToggle($('#auction-toggle'), 'allwyn.auctionHidden', 'auctionHidden', 'Auction', 'the auction panel');
initPanelToggle($('#help-toggle'), 'allwyn.helpHidden', 'helpHidden', 'Help', 'the bid explanations');

/* ----------------------------------------------------------------- API URL */

function defaultApiBase() {
    const fromQuery = new URLSearchParams(window.location.search).get('api');
    if (fromQuery) return fromQuery;
    try {
        const saved = localStorage.getItem(API_KEY);
        if (saved) return saved;
    } catch (_) { /* private mode */ }
    const host = window.location.hostname || 'localhost';
    return `http://${host}:8085`;
}

ui.api.value = defaultApiBase();

// ?seat=S in the URL, else the last choice, else nobody.
{
    const fromQuery = (linkParams().get('seat') || '').toUpperCase();
    let saved = '';
    try { saved = localStorage.getItem(SEAT_KEY) || ''; } catch (_) { /* private mode */ }
    const seat = 'NESW'.includes(fromQuery) && fromQuery ? fromQuery : saved;
    if ([...ui.seat.options].some((o) => o.value === seat)) ui.seat.value = seat;
}
// A different seat is a different game: start the board again.
ui.seat.addEventListener('change', () => {
    try { localStorage.setItem(SEAT_KEY, ui.seat.value); } catch (_) { /* nothing to keep it in */ }
    loadBoard();
});
ui.api.addEventListener('change', () => {
    try { localStorage.setItem(API_KEY, ui.api.value.trim()); } catch (_) { /* nothing to keep it in */ }
});

/* -------------------------------------------------------------- deal file */

ui.file.addEventListener('change', async () => {
    const file = ui.file.files?.[0];
    if (!file) return;
    loadDeals(file.name, await file.text());
});

/**
 * Read a deal file's text - from the file picker, or a ?lin= link - into the
 * Board list, and put a board on the table: `board` picks one by its number
 * (or 1-based position), `room` the open or closed room of a team match.
 * Returns whether any deal was found.
 */
function loadDeals(name, text, { board = null, room = null } = {}) {
    let parsed;
    try {
        parsed = parseDealFile(name, text);
    } catch (error) {
        setStatus('error', `Could not read ${name}: ${error.message}`);
        return false;
    }
    const file = { name };

    boards = groupTables(parsed.boards);
    fileName = file.name;
    renderScorecard();
    ui.board.replaceChildren(...boards.map((board, i) => {
        const option = document.createElement('option');
        option.value = String(i);
        const rooms = board.tables.length > 2 ? `, ${board.tables.length} tables`
            : board.tables.length > 1 ? ', open & closed rooms' : '';
        option.textContent = `${board.label} (dealer ${board.dealer}, vul ${board.vul}${rooms})`;
        return option;
    }));
    ui.board.disabled = boards.length === 0;

    if (boards.length === 0) {
        const option = document.createElement('option');
        option.textContent = 'No deals found';
        ui.board.replaceChildren(option);
        setStatus('error', [`No deals found in ${file.name}.`, ...parsed.errors].join(' '));
        runner = null;
        paintControls();
        return false;
    }
    const skipped = parsed.errors.length ? ` Skipped ${parsed.errors.length}: ${parsed.errors.join('; ')}` : '';
    const tables = parsed.boards.length !== boards.length ? ` (${parsed.boards.length} tables)` : '';
    setStatus(parsed.errors.length ? 'error' : 'idle',
        `${file.name}: ${boards.length} board${boards.length === 1 ? '' : 's'}${tables}.${skipped}`);

    if (board !== null && board !== '') {
        const wanted = String(board).trim();
        let index = boards.findIndex((b) => b.board === wanted);
        if (index < 0 && /^\d+$/.test(wanted) && Number(wanted) >= 1 && Number(wanted) <= boards.length) {
            index = Number(wanted) - 1;
        }
        if (index >= 0) ui.board.value = String(index);
        else setStatus('error', `${file.name}: no board ${wanted}; showing the first.`);
    }
    if (room) {
        // "open" or "closed" for a team match; for a tournament, a player's
        // name picks the table they sat at.
        const r = String(room).trim().toLowerCase();
        const all = boards.flatMap((b) => b.tables);
        const named = all.find((t) => (t.players ?? []).some((p) => p?.toLowerCase() === r))
            ?? all.find((t) => t.room?.toLowerCase().includes(r));
        preferredRoom = named?.room
            ?? (r.startsWith('c') ? 'Closed room' : r.startsWith('o') ? 'Open room' : preferredRoom);
    }
    fillRooms();
    loadBoard();
    return true;
}

ui.board.addEventListener('change', () => {
    fillRooms();
    loadBoard();
});

ui.room.addEventListener('change', () => {
    preferredRoom = ui.room.selectedOptions[0]?.textContent ?? '';
    loadBoard();
});

/**
 * The Room box, for a board played in more than one room: which table to sit
 * at - whose names are round the table - keeping the room picked last time.
 * Every room's result is compared against whichever you play.
 */
function fillRooms() {
    const group = boards[Number(ui.board.value)];
    const tables = group?.tables ?? [];
    ui.room.replaceChildren(...tables.map((table, i) => {
        const option = document.createElement('option');
        option.value = String(i);
        option.textContent = table.room ?? `Table ${i + 1}`;
        option.title = SEAT_NAMES.map((name, seat) => `${name}: ${table.players?.[seat] ?? '?'}`).join(', ');
        return option;
    }));
    const preferred = tables.findIndex((t) => t.room === preferredRoom);
    ui.room.value = String(preferred >= 0 ? preferred : 0);
    ui.roomField.hidden = tables.length < 2;
    // Two rooms of a team match, or the many tables of a tournament.
    const caption = ui.roomField.querySelector('span');
    if (caption) caption.textContent = tables.length > 2 ? `Table (${tables.length})` : 'Room';
}

/** Put the chosen board on the table, ready to play. */
function loadBoard() {
    const group = boards[Number(ui.board.value)];
    const board = group?.tables[Number(ui.room.value)] ?? group?.tables[0];
    if (!board) return;
    currentGroup = group;
    generation += 1;
    running = false;
    driving = false;

    const human = humanSeat();
    debugContext = human < 0 ? 'Deal' : 'Your table';
    state.options.humanSeats = [0, 1, 2, 3].map((seat) => seat === human);
    state.options.noHuman = human < 0;
    state.expectBidInput = false;
    state.expectCardInput = false;
    state.selectedLevel = null;
    if (dom.bidding) dom.bidding.hidden = human < 0;
    state.playerNames = playerTags(board, human);
    // Turn the table so the seat you play is at the bottom, as on BBO.
    state.rotation = human < 0 ? 0 : (human + 2) % 4;

    runner = new DealRunner(board, makeApi(), {
        emit: (message) => state.apply(message),
        log: addLogEntry,
        humanSeats: human < 0 ? [] : [human],
    });
    state.pendingTrick = null;
    state.showLastTrick = false;
    state.expectTrickConfirm = false;
    ui.logList.replaceChildren();
    paintPlayLog();
    dealEndHandled = false;
    benStarted = false;
    ui.compare.hidden = true;
    ui.compareRecorded.hidden = true;
    ui.compareRecorded.replaceChildren();
    ui.compareBen.hidden = true;
    ui.compareBenStart.hidden = true;
    ui.resultOthers.hidden = true;
    ui.resultOthersBody.replaceChildren();
    ui.resultCompare.hidden = true;
    ui.resultCompare.className = 'result-compare';
    ui.resultYouLabel.hidden = true;
    ui.resultShowCompare.hidden = true;
    ui.compareStatus.textContent = '';
    ui.compareResult.replaceChildren();
    ui.compareDecisions.replaceChildren();

    runner.step();     // 'start' is synchronous: deals the cards, asks nothing
    collapseSettings(false);   // a new board, room, seat or a restart: settings shown
    promptIfYourTurn();
    paintControls();
}

function makeApi() {
    return new BenApi(ui.api.value.trim(), {
        tournament: ui.tournament.value,
        onTrace: traceRequest,
    });
}

// The API URL and scoring are read when a deal starts; changing them mid-deal
// applies from the next request.
for (const input of [ui.api, ui.tournament]) {
    input.addEventListener('change', () => { if (runner) runner.api = makeApi(); });
}

/* ------------------------------------------------------------------ driving */

ui.play.addEventListener('click', () => {
    if (!runner || runner.done) return;
    running = !running;
    if (running) collapseSettings(true);
    paintControls();
    if (running && !driving) drive();
});

/* ------------------------------------------------- settings fold away in play */

const controlsPanel = $('#controls');
const settingsButton = $('#settings-button');
const controlsSummary = $('#controls-summary');

/**
 * Fold the settings away while a deal is played - leaving the play buttons,
 * the progress line and a summary of what is being played - or bring them
 * back. They come back by themselves when the deal ends, and on Settings.
 */
function collapseSettings(collapse) {
    controlsPanel?.classList.toggle('collapsed', collapse);
    document.body.classList.toggle('playing', collapse);
    if (settingsButton) {
        // Folded: "Settings" brings them back. Opened mid-deal: "Hide
        // settings" folds them again. Between deals there is nothing to hide.
        const midDeal = Boolean(runner && !runner.done && runner.auction.length);
        settingsButton.hidden = !collapse && !midDeal;
        settingsButton.textContent = collapse ? 'Settings' : 'Hide settings';
        settingsButton.setAttribute('aria-expanded', String(!collapse));
    }
    if (controlsSummary) controlsSummary.textContent = collapse ? playSummary() : '';
}

/** "Board 1 · Closed room · You: East", or "... · BEN plays all four". */
function playSummary() {
    const table = runner?.board;
    if (!table) return '';
    const seat = humanSeat();
    return [
        currentGroup?.label ?? table.label,
        table.room,
        seat < 0 ? 'BEN plays all four' : `You: ${SEAT_NAMES[seat]}`,
    ].filter(Boolean).join(' \u00b7 ');
}

settingsButton?.addEventListener('click', () => {
    collapseSettings(!controlsPanel.classList.contains('collapsed'));
});

ui.step.addEventListener('click', () => {
    if (!runner || runner.done || driving) return;
    drive();
});

ui.restart.addEventListener('click', loadBoard);

// On the result box: start the comparison with BEN if it is only on offer,
// then bring the panel into view.
ui.resultShowCompare.addEventListener('click', () => {
    if (!benStarted && runner?.done && humanSeat() >= 0) compareWithBen();
    showComparison();
});
ui.compareBenStart.addEventListener('click', () => {
    if (!benStarted && runner?.done && humanSeat() >= 0) compareWithBen();
});

$('#result-continue')?.addEventListener('click', () => {
    state.result = null;
    state.notify();
});

/**
 * Take steps until paused or done - or just one, for Step. A failed
 * request leaves the runner where it was, so Play or Step retries it.
 */
async function drive() {
    const mine = generation;
    driving = true;
    try {
        await takeSteps(mine);
    } finally {
        if (mine === generation) {
            driving = false;
            // Waiting for you is not a pause: after your call or card, BEN
            // carries on if it was playing on its own before.
            if (!runner?.turn?.human || runner.done) running = false;
            promptIfYourTurn();
            paintControls();
            if (runner?.done && !dealEndHandled) {
                collapseSettings(false);         // ready to pick the next board
                onDealEnd();
            }
        }
    }
}

/** Offer the bidding box or your cards as soon as it is your turn, even between Steps. */
function promptIfYourTurn() {
    if (runner && !runner.done && runner.turn?.human && !state.expectBidInput && !state.expectCardInput) {
        runner.step();     // no request: it only tells GameState to take your input
    }
}

/** After your call or card BEN carries on by itself; Pause still stops it. */
function afterInput() {
    running = true;
    paintControls();
    if (!driving) drive();
}

async function takeSteps(mine) {
    do {
        // A finished trick stays on the table until the next card is asked for.
        if (state.pendingTrick) {
            state.pendingTrick = null;
            state.expectTrickConfirm = false;
        }
        state.busy = true;
        setStatus('open', '');
        paintControls(whoIsNext());

        let outcome;
        try {
            outcome = await runner.step();
        } catch (error) {
            if (mine !== generation) return;
            state.busy = false;
            setStatus('error', error.message);
            return;
        }
        if (mine !== generation) return;
        state.busy = false;
        paintControls();
        state.notify();

        if (runner.done || outcome.kind === 'input') break;
        if (running) {
            await sleep(outcome.kind === 'trick' ? TRICK_PAUSE_MS : Number(ui.pace.value));
            if (mine !== generation) return;
        }
    } while (running && !runner.done);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** "North to bid", "West to lead" - for the progress line while BEN thinks. */
function whoIsNext() {
    const turn = runner?.turn;
    if (turn?.human) return '';
    if (!runner) return '';
    if (runner.phase === 'bidding') {
        return `${SEAT_NAMES[(runner.dealer + runner.auction.length) % 4]} to bid`;
    }
    if (runner.phase === 'lead') return `${SEAT_NAMES[(runner.contract.declarer + 1) % 4]} to lead`;
    if (runner.phase === 'play' && runner.trick.cards.length < 4) {
        const seat = (runner.trick.leader + runner.trick.cards.length) % 4;
        const forDummy = seat === runner.dummy ? ` (declarer plays dummy)` : '';
        return `${SEAT_NAMES[seat]} to play${forDummy}`;
    }
    return '';
}

function paintControls(thinking = '') {
    const ready = Boolean(runner);
    const done = Boolean(runner?.done);
    ui.play.disabled = !ready || done;
    const started = Boolean(runner?.auction.length);
    ui.play.textContent = running ? 'Pause' : started ? 'Resume' : 'Play hand';
    // Only once the page is taking your input - not while the last trick is
    // still on show, when a click on a card would do nothing.
    const yourTurn = Boolean(runner?.turn?.human) && (state.expectBidInput || state.expectCardInput);
    ui.step.disabled = !ready || done || driving || yourTurn;
    ui.restart.disabled = !ready;
    ui.board.disabled = boards.length === 0;

    if (!runner) {
        ui.progress.textContent = '';
    } else if (yourTurn && !done) {
        ui.progress.textContent = yourTurnText(runner.turn);
    } else if (thinking) {
        ui.progress.textContent = `Asking BEN: ${thinking}...`;
    } else if (done) {
        ui.progress.textContent = 'Deal complete.';
    } else if (runner.phase === 'bidding') {
        ui.progress.textContent = runner.auction.length ? `Bidding, ${runner.auction.length} calls` : 'Ready to bid.';
    } else {
        ui.progress.textContent = `Trick ${Math.min(runner.tricks.length + 1, 13)} of 13`;
    }
}

function yourTurnText({ seat, need }) {
    if (need === 'bid') return 'Your call.';
    if (runner.phase === 'lead') return 'Your lead.';
    if (seat === runner.dummy) return `Your play - from dummy (${SEAT_NAMES[seat]}).`;
    if (seat !== humanSeat()) return `Your play - for ${SEAT_NAMES[seat]}, declaring for your partner.`;
    return 'Your play.';
}

function setStatus(status, detail) {
    state.setConnection(status, detail);
}

/* ------------------------------------------------------------ comparison */

/**
 * When a deal ends. If the file recorded how the board went at the table,
 * your result is compared with that at once - no requests needed - and the
 * comparison with BEN is offered as a button. Without a recording, a deal you
 * played is compared with BEN straight away, as before. With BEN at all four
 * seats there is nobody to compare with BEN, but its result is still set
 * against a recorded one.
 */
function onDealEnd() {
    dealEndHandled = true;
    const seat = humanSeat();
    // Every table the file records for this board: one, or both rooms.
    const recordings = recordedTablesOf(currentGroup);
    const recorded = recordings.length > 0;
    const isField = recordings.length >= FIELD_MIN_TABLES;
    currentField = null;
    if (!recorded && seat < 0) {
        recordOnScorecard(runner, seat, recordings);
        return;
    }

    ui.compare.hidden = false;
    ui.resultYouLabel.textContent = seat < 0 ? "BEN's table" : 'Your table';
    ui.resultYouLabel.hidden = false;
    if (isField) showField(runner, recordings, seat);
    else if (recorded) showRecorded(runner, recordings, seat);
    recordOnScorecard(runner, seat, recordings);

    if (seat >= 0) {
        ui.compareBen.hidden = false;
        if (recorded) {
            ui.compareBenStart.hidden = false;
            ui.resultShowCompare.textContent = 'Compare with BEN';
            ui.resultShowCompare.hidden = false;
            ui.progress.textContent = `Deal complete. Compared with ${isField
                ? `the field (${recordings.length} tables)`
                : recordings.length > 1 ? 'the open and closed rooms' : 'the recorded table'}; Compare with BEN for more.`;
        } else {
            compareWithBen();
        }
    }
    scrollSidebarToTop();
}

/** The recording in the shape renderTables() and resultRow() read a runner in. */
function recordedTable(recorded, board) {
    return {
        result: {
            contract: recorded.contract ? contractString(recorded.contract) : undefined,
            tricks_taken: recorded.tricks ?? undefined,
            score: recorded.score ?? undefined,
        },
        contract: recorded.contract,
        auction: recorded.auction,
        dealer: 'NESW'.indexOf(board.dealer),
    };
}

/** The tables the file records for a board: [{label, recorded}], open room first. */
function recordedTablesOf(group) {
    return (group?.tables ?? [])
        .filter((table) => table.recorded)
        .map((table) => ({ label: table.room ?? 'Recorded', recorded: table.recorded }));
}

/**
 * Your table against each one recorded in the file: a panel section and a
 * result-box row for each - the recorded table, or the open and closed rooms.
 */
function showRecorded(played, recordings, seat) {
    const you = seat < 0 ? 'BEN' : 'You';
    const sections = recordings.map(({ label, recorded }) => {
        const table = recordedTable(recorded, played.board);
        const otherLong = label === 'Recorded' ? 'the recorded table' : `the ${label.toLowerCase()}`;
        const section = document.createElement('section');
        const title = document.createElement('h3');
        title.textContent = seat < 0 ? `BEN's table against ${otherLong}` : `Against ${otherLong}`;
        const body = document.createElement('div');
        renderTables(body, played, table, seat, { you, other: label, otherLong });
        section.append(title, body);
        addResultRow(label.replace(/ room$/, ''), table, played, seat);
        return section;
    });
    ui.compareRecorded.replaceChildren(...sections);
    ui.compareRecorded.hidden = false;
}

/* ----------------------------------------------------------------- the field */

// More recorded tables than this and the board is a tournament's: compared
// with the field in matchpoints, not table by table.
const FIELD_MIN_TABLES = 3;
let currentField = null;       // the field comparison for the deal just played

function percentText(value) {
    return value === null || value === undefined ? '-' : `${value.toFixed(1)}%`;
}

/**
 * Your result against every table recorded for the board, in matchpoints:
 * 2 for each table you beat, 1 for each you tie. A row on the result box, and
 * in the side panel the tables ranked by score with yours in its place.
 */
function showField(played, recordings, seat) {
    const view = viewSeat(seat);
    const side = view % 2 === 0 ? 1 : -1;
    const you = seat < 0 ? "BEN's table" : 'You';
    const yourScore = (played.result.score ?? 0) * side;
    const tables = recordings.map(({ label, recorded }) => ({
        label,
        table: recordedTable(recorded, played.board),
        score: Number.isFinite(recorded.score) ? recorded.score * side : null,
    }));
    const others = tables.map((t) => t.score);
    const mp = matchpoints(yourScore, others);

    // The result box: one line, however many tables.
    const row = document.createElement('tr');
    const th = document.createElement('th');
    th.textContent = 'Field';
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'field-result';
    row.append(th, td);
    ui.resultOthersBody.appendChild(row);
    ui.resultOthers.hidden = false;

    // The side panel: the verdict, then every table ranked, yours among them.
    const section = document.createElement('section');
    const title = document.createElement('h3');
    title.textContent = `${seat < 0 ? "BEN's table against" : 'Against'} the field (${mp.tables} tables)`;
    const verdict = document.createElement('p');
    const benLine = document.createElement('p');
    benLine.className = 'compare-note';
    benLine.hidden = true;
    const list = document.createElement('table');
    list.className = 'field-table';
    const head = list.createTHead().insertRow();
    for (const text of ['Table', 'Contract', '', 'Score', '']) {
        const h = document.createElement('th');
        h.textContent = text;
        head.appendChild(h);
    }
    const body = list.createTBody();
    section.append(title, verdict, benLine, list);
    ui.compareRecorded.replaceChildren(section);
    ui.compareRecorded.hidden = false;

    const entries = [{ label: you, table: played, score: yourScore, mine: true }, ...tables];
    const draw = () => {
        body.replaceChildren(...[...entries]
            .sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))
            .map((entry) => fieldLine(entry, yourScore)));
    };
    draw();

    verdict.className = `compare-verdict ${mp.percent > 50 ? 'better' : mp.percent < 50 ? 'worse' : ''}`;
    verdict.textContent = `${percentText(mp.percent)} of the matchpoints - better than ${mp.beaten}, `
        + `tied with ${mp.tied}, worse than ${mp.lost} of the ${mp.tables} tables.`;
    td.textContent = `${percentText(mp.percent)} against ${mp.tables} tables`;
    td.classList.toggle('better', mp.percent > 50);
    td.classList.toggle('worse', mp.percent < 50);

    currentField = {
        tables: mp.tables, percent: mp.percent, ben: null,
        summary() { return { tables: this.tables, percent: this.percent, ben: this.ben, seat }; },
        addBen(ben) {
            const benScore = (ben.result.score ?? 0) * side;
            const benMp = matchpoints(benScore, others);
            this.ben = benMp.percent;
            entries.push({ label: 'BEN', table: ben, score: benScore, ben: true });
            draw();
            benLine.hidden = false;
            benLine.textContent = `BEN at all four seats: ${percentText(benMp.percent)} against the same ${benMp.tables} tables.`;
            td.textContent = `${percentText(mp.percent)} against ${mp.tables} tables - BEN ${percentText(benMp.percent)}`;
        },
    };
}

/** One table in the field list: who, contract, result, score, and how yours compares with it. */
function fieldLine({ label, table, score, mine, ben }, yourScore) {
    const tr = document.createElement('tr');
    if (mine) tr.className = 'mine';
    if (ben) tr.className = 'ben';
    const cellOf = (text, className = '') => {
        const td = document.createElement('td');
        td.textContent = text;
        if (className) td.className = className;
        tr.appendChild(td);
        return td;
    };
    cellOf(label, 'who').title = label;
    const contractCell = cellOf('');
    const c = parseContract(table.result.contract);
    if (c) {
        appendCall(contractCell, `${c.level}${c.strain}`);
        contractCell.appendChild(document.createTextNode(`${c.doubling} ${c.declarer}`));
    } else {
        contractCell.textContent = 'Pass';
    }
    const tricks = table.result.tricks_taken;
    cellOf(c && Number.isFinite(tricks) ? madeShort(c.level, tricks) : '');
    cellOf(score === null ? '?' : signed(score), 'num');
    const mark = cellOf('', 'vs');
    if (!mine && !ben && score !== null) {
        mark.textContent = yourScore > score ? 'beaten' : yourScore === score ? 'tied' : 'lost';
        mark.classList.add(yourScore > score ? 'better' : yourScore === score ? 'tie' : 'worse');
    }
    return tr;
}

function addBenToField(ben) {
    currentField?.addBen(ben);
}

/** A row on the result box for another table: "Open", "Closed", "Recorded", "BEN". */
function addResultRow(label, other, yours, seat) {
    const row = document.createElement('tr');
    const th = document.createElement('th');
    th.textContent = label;
    row.appendChild(th);
    for (const className of ['contract', 'made', 'score', 'diff']) {
        const td = document.createElement('td');
        td.className = className;
        row.appendChild(td);
    }
    ui.resultOthersBody.appendChild(row);
    resultRow(row, other, yours, seat);
}

/**
 * Once a deal you played is over: what BEN would have done at each of your
 * decisions, then the whole board again with BEN at all four seats, scored
 * against yours. Both are plain API calls on positions the page already has.
 */
async function compareWithBen() {
    benStarted = true;
    ui.compareBen.hidden = false;
    ui.compareBenStart.hidden = true;
    ui.resultShowCompare.textContent = 'Show comparison';
    const mine = generation;
    const cancelled = () => mine !== generation;
    const played = runner;
    const seat = humanSeat();
    const api = played.api;

    // The panel sits at the top of a sidebar that scrolls on its own and is
    // usually scrolled down to the latest log entry by now, so the progress
    // also goes where you are looking: the result box and the progress line.
    ui.compare.hidden = false;
    ui.resultCompare.hidden = false;
    ui.resultShowCompare.hidden = false;
    ui.resultYouLabel.hidden = false;
    scrollSidebarToTop();
    const status = (text) => {
        if (cancelled()) return;
        ui.compareStatus.textContent = text;
        ui.resultCompare.textContent = text ? `Comparing with BEN: ${text}` : '';
        ui.progress.textContent = text ? `Deal complete. Comparing with BEN: ${text}` : 'Deal complete.';
    };

    debugContext = 'Review';
    status('asking about your decisions...');
    const review = await reviewDecisions(played, api, {
        isCancelled: cancelled,
        onProgress: (done, total) => status(`your decision ${Math.min(done + 1, total)} of ${total}...`),
    });
    if (cancelled()) return;
    renderDecisions(review, played);

    debugContext = "BEN's table";
    status("BEN's own table, bidding...");
    let ben;
    try {
        ben = await playBenVersion(played.board, api, {
            isCancelled: cancelled,
            onStep: (_, r) => status(r.phase === 'bidding'
                ? "BEN's own table, bidding..."
                : `BEN's own table, trick ${Math.min(r.tricks.length + 1, 13)} of 13...`),
        });
    } catch (error) {
        status('');
        ui.compareStatus.textContent = `Could not play BEN's version: ${error.message}`;
        ui.resultCompare.textContent = "Could not finish the comparison with BEN - see the panel.";
        return;
    }
    if (cancelled() || !ben) return;
    renderTables(ui.compareResult, played, ben, seat, { you: 'You', other: 'BEN', otherLong: 'BEN' });
    addResultRow('BEN', ben, played, seat);
    if (currentField) addBenToField(ben);
    updateScorecard(scorecardKey(currentGroup), {
        ben: tableResult(ben.contract, ben.result.tricks_taken, ben.result.score),
        ...(currentField ? { field: currentField.summary() } : {}),
    });
    status('');
    ui.resultCompare.hidden = true;           // the row says it now
    ui.progress.textContent = 'Deal complete. See the comparison.';
    scrollSidebarToTop();
}

/**
 * One compact row on the result box for another table's result: contract,
 * how it went, score, and the difference from yours in IMPs.
 */
function resultRow(row, other, yours, seat) {
    const [contractCell, madeCell, scoreCell, diffCell] = row.querySelectorAll('td');
    contractCell.replaceChildren();
    const c = parseContract(other.result.contract);
    if (c) {
        appendCall(contractCell, `${c.level}${c.strain}`);
        contractCell.appendChild(document.createTextNode(`${c.doubling} ${c.declarer}`));
    } else {
        contractCell.textContent = other.contract === null && other.result.score === 0 ? 'Passed out' : '?';
    }
    const tricks = other.result.tricks_taken;
    madeCell.textContent = !c ? '' : Number.isFinite(tricks) ? madeShort(c.level, tricks) : 'result ?';
    madeCell.title = c && Number.isFinite(tricks) ? `${tricks} tricks - ${contractOutcome(c.level, tricks)}` : '';
    scoreCell.textContent = Number.isFinite(other.result.score) ? (scoreLine(other.result.score) ?? '0') : '';

    diffCell.className = 'diff';
    diffCell.textContent = '';
    diffCell.title = '';
    if (Number.isFinite(other.result.score)) {
        const cmp = compareResults(yours.result, other.result, viewSeat(seat));
        diffCell.textContent = `${signed(cmp.imps)} IMP`;
        if (cmp.diff) diffCell.classList.add(cmp.diff > 0 ? 'better' : 'worse');
        diffCell.title = `${seat < 0 ? "N-S at BEN's table" : 'You'}: ${signed(cmp.diff)} points against this result`;
    }
    row.hidden = false;
    ui.resultOthers.hidden = false;
}

/** "=", "+1", "-2" - tricks against the contract. */
function madeShort(level, tricks) {
    const over = tricks - (level + 6);
    return over === 0 ? '=' : over > 0 ? `+${over}` : `\u2212${-over}`;
}

/** Whose side scores are seen from: yours, or N-S when BEN played all four. */
function viewSeat(seat) {
    return seat < 0 ? 0 : seat;
}

/** The panel is at the top of the sidebar, which scrolls on its own. */
function scrollSidebarToTop() {
    $('#sidebar')?.scrollTo({ top: 0, behavior: 'smooth' });
}

/** The result box's button: the panel into view, wherever the layout has put it. */
function showComparison() {
    scrollSidebarToTop();
    ui.compare.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * Two tables side by side - yours and BEN's, or yours and the recorded one:
 * contract, tricks, score, the verdict, and both auctions. Into `target`.
 */
function renderTables(target, yours, bens, seat, names) {
    const view = viewSeat(seat);
    const scored = Number.isFinite(bens.result.score);
    const cmp = scored ? compareResults(yours.result, bens.result, view) : null;
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const text of ['', names.you, names.other]) {
        const th = document.createElement('th');
        th.textContent = text;
        head.appendChild(th);
    }
    const body = table.createTBody();
    const row = (label, fill) => {
        const tr = body.insertRow();
        const th = document.createElement('th');
        th.textContent = label;
        tr.appendChild(th);
        for (const runner of [yours, bens]) {
            const td = tr.insertCell();
            fill(td, runner);
        }
    };
    row('Contract', (td, r) => {
        if (r.contract === null && r.result.contract === undefined && !Number.isFinite(r.result.score)) {
            td.textContent = '?';
        } else {
            appendContract(td, r.result.contract);
        }
    });
    row("Declarer's tricks", (td, r) => {
        td.className = 'num';
        td.textContent = !r.contract ? '-' : Number.isFinite(r.result.tricks_taken) ? String(r.result.tricks_taken) : '?';
    });
    row('Score', (td, r) => {
        td.className = 'num';
        td.textContent = Number.isFinite(r.result.score)
            ? signed(r.result.score * (view % 2 === 0 ? 1 : -1))
            : 'not recorded';
    });

    const verdict = document.createElement('p');
    verdict.className = 'compare-verdict';
    if (!cmp) {
        verdict.className = 'compare-note';
        verdict.textContent = 'No result recorded - contract and auction only.';
    } else if (cmp.diff === 0) {
        verdict.textContent = `Same score as ${names.otherLong}.`;
    } else {
        verdict.classList.add(cmp.diff > 0 ? 'better' : 'worse');
        verdict.textContent = `${cmp.diff > 0 ? 'Better' : 'Worse'} than ${names.otherLong} by ${Math.abs(cmp.diff)} points`
            + ` (${signed(cmp.imps)}\u00a0IMP${Math.abs(cmp.imps) === 1 ? '' : 's'}).`;     // kept on one line
        if (seat < 0) verdict.textContent = `N-S: ${verdict.textContent}`;
    }

    const auctions = [auctionLine(names.you, yours.auction, bens.auction, yours.dealer)];
    if (bens.auction.length) auctions.push(auctionLine(names.other, bens.auction, yours.auction, yours.dealer));
    else {
        const note = document.createElement('p');
        note.className = 'compare-note';
        note.textContent = `${names.other}: auction not recorded.`;
        auctions.push(note);
    }
    target.replaceChildren(table, verdict, ...auctions);
    return cmp;
}

function signed(n) {
    return n > 0 ? `+${n}` : String(n);
}

/** "4♥X by South", or "Passed out". */
function appendContract(parent, contract) {
    const c = parseContract(contract);
    if (!c) {
        parent.textContent = 'Passed out';
        return;
    }
    appendCall(parent, `${c.level}${c.strain}`);
    parent.appendChild(document.createTextNode(`${c.doubling} by ${SEAT_NAMES['NESW'.indexOf(c.declarer)]}`));
}

/** One table's calls in order, marking where they part from the other's. */
function auctionLine(label, calls, other, dealer) {
    const p = document.createElement('p');
    p.className = 'compare-auction';
    const name = document.createElement('span');
    name.className = 'label';
    name.textContent = `${label}:`;
    p.appendChild(name);
    calls.forEach((call, i) => {
        const span = document.createElement('span');
        span.className = call === other[i] ? 'call' : 'call differs';
        span.title = `${SEAT_NAMES[(dealer + i) % 4]}${call === other[i] ? '' : ' - differs'}`;
        appendCall(span, call === 'PASS' ? 'Pass' : call);
        p.append(span, ' ');         // somewhere for a long auction to wrap
    });
    return p;
}

/** How often you did what BEN would have, and each place you did not. */
function renderDecisions(review, played) {
    const choices = review.filter((d) => !d.forced && !d.error);
    const agreed = choices.filter((d) => d.same).length;
    const forced = review.filter((d) => d.forced).length;
    const failed = review.filter((d) => d.error).length;

    const summary = document.createElement('p');
    summary.className = 'compare-summary';
    summary.textContent = `You made the same choice as BEN ${agreed} of ${choices.length} times`
        + (forced ? ` (${forced} forced card${forced === 1 ? '' : 's'} not counted)` : '')
        + (failed ? `; ${failed} could not be checked` : '')
        + '.';

    const list = document.createElement('ol');
    let callNumber = 0;
    for (const d of review) {
        if (d.kind === 'bid') callNumber += 1;
        if (d.same || d.forced) continue;

        const item = document.createElement('li');
        const where = document.createElement('span');
        where.className = 'where';
        where.textContent = d.kind === 'bid'
            ? `Your call ${callNumber}`
            : d.index === 0
                ? 'Opening lead'
                : `Trick ${Math.floor(d.index / 4) + 1}${d.seat === played.dummy ? ', from dummy'
                    : d.seat !== humanSeat() ? `, for ${SEAT_NAMES[d.seat]}` : ''}`;
        item.appendChild(where);

        const yours = document.createElement('span');
        yours.className = 'yours';
        appendAction(yours, d);
        item.append(document.createTextNode('You '), yours);

        if (d.error) {
            item.appendChild(document.createTextNode(` - BEN could not say (${d.error})`));
        } else {
            const bens = document.createElement('span');
            bens.className = 'bens';
            appendAction(bens, { ...d, action: d.ben });
            item.append(document.createTextNode(', BEN '), bens);
            const why = document.createElement('span');
            why.className = 'why';
            if (d.explanation) appendSuitText(why, d.explanation);
            else if (d.who) why.textContent = d.who;
            if (why.childNodes.length) item.appendChild(why);
        }
        list.appendChild(item);
    }
    ui.compareDecisions.replaceChildren(summary, ...(list.children.length ? [list] : []));
}

function appendAction(parent, { kind, action }) {
    if (kind === 'bid') appendCall(parent, action === 'PASS' ? 'Pass' : action);
    else appendCard(parent, action);
}

/** "♠10" as nodes, the pip coloured. */
function appendCard(parent, card) {
    const suit = card[0];
    const pip = document.createElement('span');
    pip.className = `suit ${suitClass('SHDC'.indexOf(suit))}`;
    pip.textContent = SUIT_PIPS[suit];
    parent.append(pip, document.createTextNode(card[1] === 'T' ? '10' : card[1]));
}

/* ------------------------------------------------------------- scorecard */

// Saved in the browser, one list of rows per deal file, so a session's
// scorecard survives a reload and each file keeps its own.
const SCORECARD_KEY = 'allwyn.scorecard';
const scorecardUi = {
    panel: $('#scorecard'),
    file: $('#scorecard-file'),
    table: $('#scorecard-table'),
    foot: $('#scorecard-foot'),
};

function loadScorecards() {
    try { return JSON.parse(localStorage.getItem(SCORECARD_KEY) || '{}') || {}; } catch (_) { return {}; }
}

let scorecards = loadScorecards();

function saveScorecards() {
    try { localStorage.setItem(SCORECARD_KEY, JSON.stringify(scorecards)); } catch (_) { /* kept for this visit only */ }
}

function scorecardRows() {
    return scorecards[fileName] ?? [];
}

/** A board's key on the scorecard: the board, whichever room it was played in. */
function scorecardKey(group) {
    return group.label;
}

/**
 * A finished deal onto the scorecard, with every recorded table for the board
 * - replacing the row if the board was played before, in either room.
 */
function recordOnScorecard(played, seat, recordings) {
    const group = currentGroup;
    const row = scorecardRow({
        key: scorecardKey(group),
        board: group.board,
        label: played.board.label,
        seat,
        ours: tableResult(played.contract, played.result.tricks_taken, played.result.score),
        // A tournament's field is one summary line, not a line per table.
        recorded: currentField ? [] : recordings.map(({ label, recorded }) => ({
            label, result: tableResult(recorded.contract, recorded.tricks, recorded.score),
        })),
        field: currentField ? currentField.summary() : null,
    });
    const rows = scorecardRows().filter((r) => r.key !== row.key);
    rows.push(row);
    scorecards[fileName] = rows;
    saveScorecards();
    renderScorecard();
}

function updateScorecard(key, changes) {
    const row = scorecardRows().find((r) => r.key === key);
    if (!row) return;
    Object.assign(row, changes);
    saveScorecards();
    renderScorecard();
}

$('#scorecard-clear')?.addEventListener('click', () => {
    delete scorecards[fileName];
    saveScorecards();
    renderScorecard();
});

$('#scorecard-csv')?.addEventListener('click', () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([toCsv(scorecardRows())], { type: 'text/csv' }));
    link.download = `${(fileName || 'deals').replace(/\.[^.]+$/, '')}-scorecard.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
});

function renderScorecard() {
    const rows = scorecardRows();
    scorecardUi.panel.hidden = rows.length === 0;
    scorecardUi.file.textContent = fileName;
    // A <tbody> per board, in the order played - the latest at the bottom.
    scorecardUi.table.querySelectorAll('tbody').forEach((body) => body.remove());
    for (const row of rows) scorecardUi.table.insertBefore(scorecardBoard(row), scorecardUi.foot);
    scorecardUi.foot.replaceChildren(...scorecardTotals(rows));
    const scroll = scorecardUi.table.parentElement;
    scroll.scrollTop = scroll.scrollHeight;
}

/** One board: a line each for your table, the recorded one and BEN's. */
function scorecardBoard(row) {
    const body = document.createElement('tbody');
    const lines = boardLines(row);
    lines.forEach((line, i) => {
        const tr = document.createElement('tr');
        tr.className = `sc-${line.table}`;
        if (i === 0) {
            const board = document.createElement('td');
            board.className = 'sc-board';
            board.rowSpan = lines.length;
            board.textContent = row.board || row.label;
            board.title = `${row.label}${row.seat < 0 ? ' - BEN played all four' : ` - you played ${SEAT_NAMES[row.seat]}`}`;
            tr.appendChild(board);
        }
        tr.appendChild(cell('sc-table', line.label));

        if (!line.result) {
            // Nothing for this table yet: not recorded in the file, or BEN not
            // asked - or the field's summary, which has no single result.
            const missing = cell(line.table === 'field' ? 'sc-field' : 'sc-missing', line.missing);
            missing.colSpan = 4;
            tr.appendChild(missing);
        } else {
            const contract = cell('sc-contract', '');
            appendContractText(contract, line.result);
            tr.appendChild(contract);
            tr.appendChild(cell('sc-result', outcomeText(line.result)));
            const split = weThey(line.result.score, row.seat);
            tr.appendChild(cell('sc-num', split?.we ?? ''));
            tr.appendChild(cell('sc-num', split?.they ?? ''));
        }
        body.appendChild(tr);
    });
    return body;
}

/** A total line per table that has any scores: You, each recorded table, BEN. */
function scorecardTotals(rows) {
    const lines = [];
    for (const { key, label, we, they } of totals(rows)) {
        const tr = document.createElement('tr');
        tr.appendChild(cell('', lines.length === 0 ? 'Total' : ''));
        const name = key === 'ours' && rows.length && rows.every((r) => r.seat < 0) ? 'BEN (all four)' : label;
        tr.appendChild(cell('sc-table', name));
        const blank = cell('', '');
        blank.colSpan = 2;
        tr.appendChild(blank);
        tr.appendChild(cell('sc-num', we));
        tr.appendChild(cell('sc-num', they));
        lines.push(tr);
    }
    return lines;
}

function cell(className, text) {
    const td = document.createElement('td');
    if (className) td.className = className;
    td.textContent = String(text);
    return td;
}

/** "3♦N", with the pip coloured, or "Pass". */
function appendContractText(parent, result) {
    const text = contractText(result, (strain) => `\u0000${strain}\u0000`);
    for (const [i, part] of text.split('\u0000').entries()) {
        if (i % 2 === 1) {
            if (part === 'N') parent.appendChild(document.createTextNode('NT'));
            else appendSuitText(parent, `!${part}`);
        } else if (part) {
            parent.appendChild(document.createTextNode(part));
        }
    }
}

/* ---------------------------------------------------------------- debug */

// What the requests going out now are for, shown on each debug row: the deal
// itself, a hint, or one of the two halves of the comparison with BEN.
let debugContext = 'Deal';
const debugEntries = [];
const debugRows = new Map();          // request id -> its <li>
const debugUi = {
    panel: $('#debug'),
    list: $('#debug-list'),
    count: $('#debug-count'),
};

let debugShown = initialDebugShown();
const debugToggle = $('#debug-toggle');
paintDebugToggle();
debugToggle?.addEventListener('click', () => {
    debugShown = !debugShown;
    try {
        if (debugShown) localStorage.setItem(DEBUG_KEY, '1');
        else localStorage.removeItem(DEBUG_KEY);
    } catch (_) { /* nothing to remember it with */ }
    paintDebugToggle();
    if (debugShown) debugUi.panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

function initialDebugShown() {
    const flag = (new URLSearchParams(window.location.search).get('debug') || '').toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(flag)) return true;
    if (['0', 'false', 'no', 'off'].includes(flag)) return false;
    try { return localStorage.getItem(DEBUG_KEY) === '1'; } catch (_) { return false; }
}

/**
 * "BEN's decisions" - every call and card with the engine that chose it - is
 * a debugging aid, so it shows only while debug mode is on (and has entries).
 * It is recorded either way, so turning Debug on mid-deal shows it all.
 */
function paintPlayLog() {
    ui.log.hidden = !(debugShown && ui.logList.children.length > 0);
}

function paintDebugToggle() {
    paintPlayLog();
    if (debugUi.panel) debugUi.panel.hidden = !debugShown;
    if (!debugToggle) return;
    debugToggle.textContent = debugShown ? 'Hide Debug' : 'Debug';
    debugToggle.setAttribute('aria-pressed', String(debugShown));
    debugToggle.setAttribute('aria-label', debugShown ? 'Hide the API debug log' : 'Show the API debug log');
}

if (debugUi.panel) {
    $('#debug-clear')?.addEventListener('click', () => {
        debugEntries.length = 0;
        debugRows.clear();
        debugUi.list.replaceChildren();
        paintDebugCount();
    });
    $('#debug-copy')?.addEventListener('click', async () => {
        const text = JSON.stringify(debugEntries, null, 2);
        try {
            await navigator.clipboard.writeText(text);
            showNotice(`Copied ${debugEntries.length} request${debugEntries.length === 1 ? '' : 's'} as JSON.`);
        } catch (_) {
            // No clipboard (http on another host, or permission refused): hand it over as a file.
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
            link.download = `ben-api-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
            link.click();
            URL.revokeObjectURL(link.href);
        }
    });
}

/** BenApi's onTrace: one entry per request, filled in when the answer comes back. */
function traceRequest(event) {
    if (event.event === 'request') {
        const entry = {
            id: event.id,
            context: debugContext,
            time: new Date().toISOString(),
            path: event.path,
            url: event.url,
            params: event.params,
            status: 'pending',
        };
        debugEntries.push(entry);
        if (debugEntries.length > DEBUG_MAX_ENTRIES) {
            const dropped = debugEntries.shift();
            debugRows.get(dropped.id)?.remove();
            debugRows.delete(dropped.id);
        }
        addDebugRow(entry);
    } else {
        const entry = debugEntries.find((e) => e.id === event.id);
        if (!entry) return;
        entry.ms = Math.round(event.ms);
        entry.httpStatus = event.status ?? null;
        entry.status = event.event === 'response' ? 'ok' : 'error';
        if (event.body !== undefined) entry.response = event.body;
        if (event.error) entry.error = event.error;
        updateDebugRow(entry);
    }
    paintDebugCount();
}

function paintDebugCount() {
    const failed = debugEntries.filter((e) => e.status === 'error').length;
    const pending = debugEntries.filter((e) => e.status === 'pending').length;
    debugUi.count.textContent = `${debugEntries.length} request${debugEntries.length === 1 ? '' : 's'}`
        + (pending ? `, ${pending} pending` : '')
        + (failed ? `, ${failed} failed` : '');
}

function addDebugRow(entry) {
    const list = debugUi.list;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;

    const item = document.createElement('li');
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    details.appendChild(summary);
    // The request and response are only laid out when the row is opened: a
    // /play answer with its samples runs to hundreds of lines.
    details.addEventListener('toggle', () => {
        if (details.open) fillDebugDetail(details, entry);
    });
    item.appendChild(details);
    list.appendChild(item);
    debugRows.set(entry.id, item);
    updateDebugRow(entry);
    if (atBottom) list.scrollTop = list.scrollHeight;
}

function updateDebugRow(entry) {
    const item = debugRows.get(entry.id);
    if (!item) return;
    const summary = item.querySelector('summary');
    const cell = (className, text, title) => {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = text;
        if (title) span.title = title;
        return span;
    };
    const answer = entry.response?.bid ?? entry.response?.card
        ?? (entry.response?.explanation !== undefined ? entry.response.explanation : '')
        ?? '';
    const status = entry.status === 'pending' ? '...'
        : entry.status === 'ok' ? String(entry.httpStatus)
        : String(entry.httpStatus ?? 'ERR');
    summary.replaceChildren(
        cell('id', `#${entry.id}`),
        cell('time', new Date(entry.time).toLocaleTimeString([], { hour12: false }), entry.time),
        cell('context', entry.context),
        cell('path', entry.path),
        cell('seat', entry.params?.seat ?? ''),
        cell(entry.status === 'error' ? 'answer error' : 'answer', entry.status === 'error' ? entry.error : String(answer),
            entry.status === 'error' ? entry.error : `${entry.response?.who ?? ''}`),
        cell(`http ${entry.status === 'ok' ? 'ok' : entry.status === 'pending' ? 'pending' : 'fail'}`, status),
        cell('ms', entry.ms === undefined ? '' : `${(entry.ms / 1000).toFixed(2)}s`),
    );
    const details = item.querySelector('details');
    if (details.open) fillDebugDetail(details, entry);
}

function fillDebugDetail(details, entry) {
    details.querySelector('.detail')?.remove();
    const box = document.createElement('div');
    box.className = 'detail';
    const heading = (text) => {
        const h = document.createElement('h3');
        h.textContent = text;
        return h;
    };
    const pre = (value) => {
        const p = document.createElement('pre');
        p.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        return p;
    };
    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = `GET ${entry.url}`;
    box.append(heading('Request'), url, pre(entry.params));
    if (entry.error) {
        const error = document.createElement('div');
        error.className = 'error';
        error.textContent = entry.error;
        box.append(heading('Error'), error);
    }
    if (entry.response !== undefined) box.append(heading(`Response - HTTP ${entry.httpStatus}, ${entry.ms} ms`), pre(entry.response));
    else if (entry.status === 'pending') box.append(heading('Response'), pre('waiting...'));
    details.appendChild(box);
}

/* -------------------------------------------------------- draggable dialogs */

/**
 * Let a dialog be moved by its title bar, so it can be dragged off your
 * cards. Where it was left is remembered, per dialog, for the next time it
 * opens - and pulled back on screen if the window has since got smaller.
 */
function makeDraggable(dialog) {
    const handle = dialog?.querySelector('h2');
    if (!handle) return;
    dialog.classList.add('draggable');
    const key = `allwyn.dialogPos.${dialog.id}`;

    const place = (left, top) => {
        const rect = dialog.getBoundingClientRect();
        // Keep it all on screen - its buttons included - wherever it fits;
        // when it is bigger than the window, keep its title bar reachable.
        const x = Math.max(0, Math.min(left, window.innerWidth - rect.width));
        const y = Math.max(0, Math.min(top, window.innerHeight - Math.min(rect.height, window.innerHeight)));
        dialog.style.margin = '0';
        dialog.style.inset = 'auto';
        dialog.style.left = `${x}px`;
        dialog.style.top = `${y}px`;
        return { x, y };
    };

    // Opening: put it back where it was last left, if anywhere.
    const open = dialog.showModal.bind(dialog);
    dialog.showModal = () => {
        open();
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { /* none */ }
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(saved.x, saved.y);
    };

    let start = null;
    handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        const rect = dialog.getBoundingClientRect();
        start = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
        try { handle.setPointerCapture(event.pointerId); } catch (_) { /* moves still reach the handle */ }
        dialog.classList.add('dragging');
        event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
        if (!start) return;
        place(event.clientX - start.dx, event.clientY - start.dy);
    });
    const finish = (event) => {
        if (!start) return;
        start = null;
        dialog.classList.remove('dragging');
        try { handle.releasePointerCapture(event.pointerId); } catch (_) { /* was not captured */ }
        const rect = dialog.getBoundingClientRect();
        try { localStorage.setItem(key, JSON.stringify({ x: rect.left, y: rect.top })); } catch (_) { /* this visit only */ }
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    // Double-click the title bar to put it back in the middle.
    handle.addEventListener('dblclick', () => {
        dialog.style.margin = dialog.style.inset = dialog.style.left = dialog.style.top = '';
        try { localStorage.removeItem(key); } catch (_) { /* nothing kept */ }
    });
}

makeDraggable($('#choice-dialog'));
makeDraggable($('#hint-dialog'));

/* ------------------------------------------------------------ your turn */

/**
 * Bidding box, as in allwyn.main.js: a level reveals the strains still legal,
 * then a strain, PASS, X or XX makes the call.
 */
dom.bidding?.addEventListener('click', (event) => {
    const target = event.target;
    if (!state.expectBidInput || target.classList.contains('invalid')) return;

    if (target.dataset.level) {
        state.selectedLevel = Number(target.dataset.level);
        state.notify();
        return;
    }
    const symbol = target.getAttribute('symbol');
    if (symbol) {
        if (state.selectedLevel !== null) makeCall(`${state.selectedLevel}${symbol}`);
        return;
    }
    const text = target.textContent?.trim();
    if (text === 'Hint') showHint();
    else if (text === 'Choice') showChoices();
    else if (['PASS', 'X', 'XX'].includes(text)) makeCall(text);
});

async function makeCall(call) {
    const turn = runner?.turn;
    if (!turn?.human || turn.need !== 'bid') return;
    state.expectBidInput = false;
    state.selectedLevel = null;
    state.busy = true;
    state.notify();

    // What the call shows, for the explanations panel. A failure here only
    // costs the explanation, not the call.
    let explanation = '';
    const mine = generation;
    try {
        const response = await runner.api.explain({
            seat: SEAT_NAMES[turn.seat][0],
            dealer: runner.board.dealer,
            vul: runner.board.vul,
            auction: [...runner.auction, call],
        });
        explanation = response.explanation ?? '';
    } catch (_) { /* leave it blank */ }
    if (mine !== generation) return;

    state.busy = false;
    try {
        runner.submitCall(call, explanation);
    } catch (error) {
        state.expectBidInput = true;
        showNotice(error.message);
    }
    state.notify();
    afterInput();
}

/** Clicking one of your cards - or dummy's, when you declare - plays it. */
function onCardActivate(event) {
    const element = event.target.closest('.card');
    if (!element || !runner?.turn?.human || runner.turn.need !== 'card') return;
    const card = new Card(element.getAttribute('symbol'));
    if (!state.canPlay(card)) return;
    // Clear the last trick off the table, or your card would land under it.
    state.pendingTrick = null;
    state.expectTrickConfirm = false;
    try {
        runner.submitCard(card.symbol);
    } catch (error) {
        showNotice(error.message);
        return;
    }
    state.expectCardInput = false;
    state.notify();
    afterInput();
}

document.body.addEventListener('click', onCardActivate);
document.body.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('card')) {
        event.preventDefault();
        onCardActivate(event);
    }
});

/**
 * The calls open to you here, each with what it would show in BEN's bidding
 * system, from gameapi.py's /bids. Clicking one makes it.
 */
async function showChoices() {
    const turn = runner?.turn;
    if (!turn?.human || turn.need !== 'bid') return;
    const auction = [...runner.auction];
    state.busy = true;
    state.notify();
    let list;
    const previousContext = debugContext;
    debugContext = 'Choice';
    try {
        list = await runner.api.choices({ auction });
    } catch (error) {
        showNotice(error.message);
        return;
    } finally {
        debugContext = previousContext;
        state.busy = false;
        state.notify();
    }
    // The position may have moved on while the answer was coming.
    if (runner.turn?.need !== 'bid' || runner.auction.length !== auction.length) return;

    const dialog = $('#choice-dialog');
    const body = $('#choice-body');
    if (!dialog || !body || !Array.isArray(list)) return;

    const choices = list.map((c) => ({ ...c, call: normaliseCall(c.bid) }))
        .filter((c) => isLegalCall(auction, c.call));
    const meaningful = choices.filter((c) => meaningOf(c).name || meaningOf(c).detail);
    const bare = choices.filter((c) => !meaningOf(c).name && !meaningOf(c).detail);

    const intro = document.createElement('p');
    intro.className = 'choice-intro';
    intro.appendChild(document.createTextNode(auction.length
        ? `Your calls as ${SEAT_NAMES[turn.seat]} after `
        : `Your calls as ${SEAT_NAMES[turn.seat]}, opening the bidding`));
    auction.forEach((call, i) => {
        if (i) intro.appendChild(document.createTextNode(' '));
        appendCall(intro, call === 'PASS' ? 'Pass' : call);
    });
    intro.appendChild(document.createTextNode(', and what each would show in BEN\'s system. Click one to make it.'));

    const children = [intro, choiceList(meaningful, dialog)];
    if (bare.length) {
        const more = document.createElement('details');
        more.className = 'choice-more';
        const summary = document.createElement('summary');
        summary.textContent = `${bare.length} more call${bare.length === 1 ? '' : 's'} with no agreed meaning`;
        more.append(summary, choiceList(bare, dialog));
        children.push(more);
    }
    body.replaceChildren(...children);
    dialog.showModal();
}

/** "Stayman -- ; 7+ HCP; Artificial" -> name "Stayman", detail "7+ HCP; Artificial". */
function meaningOf(choice) {
    const [name = '', detail = ''] = String(choice.m ?? '').split(' -- ');
    return {
        name: name.trim(),
        detail: detail.replace(/^[\s;]+/, '').trim(),
    };
}

function choiceList(choices, dialog) {
    const list = document.createElement('ul');
    list.className = 'choice-list';
    for (const choice of choices) {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'choice-call';
        appendCall(button, choice.call === 'PASS' ? 'Pass' : choice.call);
        button.addEventListener('click', () => {
            dialog.close();
            makeCall(choice.call);
        });

        const text = document.createElement('div');
        // Pass is offered as a call, but without its "meaning".
        const { name, detail } = choice.call === 'PASS' ? { name: '', detail: '' } : meaningOf(choice);
        if (name) {
            const strong = document.createElement('span');
            strong.className = 'choice-name';
            appendSuitText(strong, name);
            text.appendChild(strong);
        }
        if (choice.Alert) {
            const alert = document.createElement('span');
            alert.className = 'choice-alert';
            alert.textContent = 'Alert';
            text.appendChild(alert);
        }
        if (detail) {
            const span = document.createElement('span');
            span.className = 'choice-detail';
            appendSuitText(span, detail);
            text.appendChild(span);
        }
        item.append(button, text);
        list.appendChild(item);
    }
    return list;
}

/** BEN's choice for your seat, with what it considered. */
async function showHint() {
    const turn = runner?.turn;
    if (!turn?.human || turn.need !== 'bid') return;
    state.busy = true;
    state.notify();
    let response;
    const previousContext = debugContext;
    debugContext = 'Hint';
    try {
        response = await runner.api.bid({
            hand: runner.board.hands[turn.seat],
            seat: 'NESW'[turn.seat],
            dealer: runner.board.dealer,
            vul: runner.board.vul,
            auction: runner.auction,
        });
    } catch (error) {
        showNotice(error.message);
        return;
    } finally {
        debugContext = previousContext;
        state.busy = false;
        state.notify();
    }

    const dialog = $('#hint-dialog');
    const body = $('#hint-body');
    if (!dialog || !body) return;
    body.replaceChildren();
    const suggestion = document.createElement('p');
    suggestion.appendChild(document.createTextNode('BEN suggests: '));
    appendCall(suggestion, response.bid);
    body.appendChild(suggestion);
    if (response.explanation && normaliseCall(response.bid) !== 'PASS') {
        const explanation = document.createElement('p');
        appendSuitText(explanation, response.explanation);
        body.appendChild(explanation);
    }
    if (response.candidates?.length) {
        const heading = document.createElement('p');
        heading.textContent = 'BEN considered:';
        const list = document.createElement('ul');
        for (const candidate of response.candidates) {
            const item = document.createElement('li');
            appendCall(item, candidate.call);
            item.appendChild(document.createTextNode(` - score ${candidate.insta_score}`));
            list.appendChild(item);
        }
        body.append(heading, list);
    }

    // Accept: make BEN's suggested call, as long as it is still your call at
    // the point the hint was for.
    const accept = $('#hint-accept');
    const call = normaliseCall(response.bid);
    const asked = runner.auction.length;
    if (accept) {
        accept.textContent = 'Accept ';
        appendCall(accept, call === 'PASS' ? 'Pass' : call);
        accept.onclick = () => {
            dialog.close();
            if (runner.turn?.human && runner.turn.need === 'bid' && runner.auction.length === asked) makeCall(call);
        };
    }
    dialog.showModal();
}

function showNotice(text, ms = 4000) {
    const el = $('#notice');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(showNotice.timer);
    showNotice.timer = setTimeout(() => { el.hidden = true; }, ms);
}

/* -------------------------------------------------------------- the log */

function addLogEntry(entry) {
    const item = document.createElement('li');

    const when = document.createElement('span');
    when.className = 'when';
    const seat = document.createElement('span');
    seat.className = 'seat';
    seat.textContent = 'NESW'[entry.seat];
    const action = document.createElement('span');
    action.className = 'action';
    const who = document.createElement('span');
    who.className = 'who';

    if (entry.phase === 'bid') {
        when.textContent = 'Bid';
        appendCall(action, entry.action === 'PASS' ? 'Pass' : entry.action);
    } else {
        when.textContent = `T${entry.trick}`;
        appendCard(action, entry.action);
        if (runner && runner.trick.cards.length === 1) item.classList.add('trick-start');
    }

    who.textContent = describe(entry);
    who.title = who.textContent;
    item.append(when, seat, action, who);
    ui.logList.appendChild(item);
    ui.logList.scrollTop = ui.logList.scrollHeight;
    paintPlayLog();
}

/** "Simulation - 72% to make" or the engine name alone when that's all there is. */
function describe({ who, response }) {
    const parts = [who || 'BEN'];
    const top = response?.candidates?.[0];
    if (top && Number.isFinite(top.p_make_contract)) {
        parts.push(`${Math.round(top.p_make_contract * 100)}% make`);
    }
    if (top && Number.isFinite(top.expected_tricks_sd)) {
        parts.push(`${top.expected_tricks_sd.toFixed(1)} tricks`);
    }
    return parts.join(' - ');
}

/* --------------------------------------------------------- panel toggles */

/** Show/hide buttons, remembered between visits - as in allwyn.main.js. */
function initPanelToggle(button, key, field, noun, description) {
    if (!button) return;
    try { state[field] = localStorage.getItem(key) === '1'; } catch (_) { /* shown */ }
    const paint = () => {
        button.textContent = `${state[field] ? 'Show' : 'Hide'} ${noun}`;
        button.setAttribute('aria-pressed', String(state[field]));
        button.setAttribute('aria-label', `${state[field] ? 'Show' : 'Hide'} ${description}`);
    };
    paint();
    button.addEventListener('click', () => {
        state[field] = !state[field];
        try {
            if (state[field]) localStorage.setItem(key, '1');
            else localStorage.removeItem(key);
        } catch (_) { /* nothing to remember it with */ }
        paint();
        state.notify();
    });
}

render(state, dom);
paintControls();

/* --------------------------------------------------- a deal from the link */

/**
 * The link's settings, from its query (?seat=S) and its fragment (#seat=S)
 * alike, the fragment winning. A deal handed over in the link belongs in the
 * fragment: browsers never send that to the server, whose limit on a URL is
 * about 8KB - less than a team match's .lin - while the fragment can run to
 * megabytes.
 */
function linkParams() {
    const merged = new URLSearchParams(window.location.search);
    for (const [key, value] of new URLSearchParams(window.location.hash.slice(1))) merged.set(key, value);
    return merged;
}

/**
 * Open straight onto a deal from the URL, so a notebook or script can hand
 * one over without the file picker:
 *
 *   allwyn-api.html#lin=<the .lin, URL-encoded>&name=board5.lin&board=5&room=closed&seat=S
 *
 * lin is the file's contents (as BBO's handviewer takes it); name is what the
 * scorecard keeps it under; board, room and seat are optional - seat is read
 * with the other settings above. ?lin= works too, for a short file. Nothing
 * is played until Play hand.
 *
 *   allwyn-api.html?file=/boards/Allwyn/WeeklyFree.csv&seat=S&room=<player>
 *
 * file instead fetches a deal file the app server has under Boards/ - for one
 * too big to put in a link, like a tournament's CSV. room may name a player,
 * to sit at their table.
 */
async function openFromLink() {
    const params = linkParams();
    const lin = params.get('lin');
    const file = params.get('file');
    if (!lin && !file) return;
    // The seat in the link wins over the one remembered from last time.
    const seat = (params.get('seat') || '').toUpperCase();
    if ([...ui.seat.options].some((o) => o.value === seat)) ui.seat.value = seat;
    const options = { board: params.get('board'), room: params.get('room') };
    if (file) {
        // Only from this server: the link names a file, it cannot point elsewhere.
        const url = new URL(file, window.location.href);
        if (url.origin !== window.location.origin) {
            setStatus('error', `Not opening ${file}: only files from this server can be loaded by link.`);
            return;
        }
        const name = params.get('name') || decodeURIComponent(url.pathname.split('/').pop());
        try {
            const response = await fetch(url, { cache: 'no-cache' });
            if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
            loadDeals(name, await response.text(), options);
        } catch (error) {
            setStatus('error', `Could not load ${file}: ${error.message}`);
        }
        return;
    }
    const name = params.get('name') || 'from-link.lin';
    loadDeals(name.toLowerCase().endsWith('.pbn') || name.toLowerCase().endsWith('.lin') ? name : `${name}.lin`,
        lin, options);
}

openFromLink();
// A tab already showing this page only gets a new #fragment, not a reload,
// when it is sent another #lin= link: load that deal too.
window.addEventListener('hashchange', openFromLink);
