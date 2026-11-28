#!/usr/bin/env python3
"""
image2lin.py - turn a picture of a bridge deal into a BBO .lin file.

A screenshot of a BBO table (or any diagram showing the four hands) is read
by Claude, which returns the deal as structured JSON: board number, dealer,
vulnerability, player names, the four hands and any auction shown. That JSON
is then checked - 13 cards a hand, 52 different cards, a legal auction - and
written as a .lin file that allwyn-api.html, BBO's handviewer and BEN's
tools all read.

Reading the image is the only step that calls the API; checking and writing
the .lin are plain code. So a misread card is caught before anything is
written, and a deal can be corrected by hand and written without the image:

    python scripts/image2lin.py table.png                  # -> table.lin
    python scripts/image2lin.py table.png -o Boards/x.lin
    python scripts/image2lin.py table.png --json-out deal.json   # keep what was read
    python scripts/image2lin.py --json deal.json -o x.lin  # write from (edited) JSON

Reading an image needs the Anthropic SDK (pip install anthropic) and an API
key in ANTHROPIC_API_KEY. --json needs neither.

The JSON, read or written by hand:

    {
      "board": 5,                      # optional; dealer and vul follow from it
      "dealer": "N",                   # optional when board is given
      "vulnerability": "NS",           # None | NS | EW | Both; optional with board
      "players": {"N": "Robot", "E": "Robot", "S": "iit_bombay", "W": "Robot"},
      "hands": {                       # S H D C holdings; "10" or "T" for ten
        "N": {"S": "J43", "H": "K96", "D": "T853", "C": "765"},
        ...                            # one hand may be left out: it is worked out
      },
      "auction": ["P", "P", "2N", "P", "3N", "P", "P", "P"],  # from the dealer
      "tricks": null                   # optional: declarer's tricks, written as a claim
    }
"""

import argparse
import base64
import json
import mimetypes
import sys
from pathlib import Path

SEATS = 'NESW'
SUITS = 'SHDC'
RANKS = 'AKQJT98765432'
STRAINS = 'CDHSN'

# The 16-board cycle: dealer and vulnerability from the board number.
VUL_CYCLE = ['None', 'NS', 'EW', 'Both', 'NS', 'EW', 'Both', 'None',
             'EW', 'Both', 'None', 'NS', 'Both', 'None', 'NS', 'EW']

MODEL = 'claude-opus-5-5'


class DealError(ValueError):
    """The deal as read cannot be written: says what is wrong with it."""


# --------------------------------------------------------------- the image

def nullable(schema):
    """A value of `schema`, or null. The API wants anyOf for this, not a list of types."""
    return {'anyOf': [schema, {'type': 'null'}]}


HAND_SCHEMA = {
    'type': 'object',
    'properties': {suit: {'type': 'string'} for suit in SUITS},
    'required': list(SUITS),
    'additionalProperties': False,
}

DEAL_SCHEMA = {
    'type': 'object',
    'properties': {
        'board': nullable({'type': 'integer'}),
        'dealer': nullable({'type': 'string', 'enum': list(SEATS)}),
        'vulnerability': nullable({'type': 'string', 'enum': ['None', 'NS', 'EW', 'Both']}),
        'players': {
            'type': 'object',
            'properties': {seat: nullable({'type': 'string'}) for seat in SEATS},
            'required': list(SEATS),
            'additionalProperties': False,
        },
        'hands': {
            'type': 'object',
            'properties': {seat: nullable(HAND_SCHEMA) for seat in SEATS},
            'required': list(SEATS),
            'additionalProperties': False,
        },
        'auction': {'type': 'array', 'items': {'type': 'string'}},
        'tricks': nullable({'type': 'integer'}),
        'notes': {'type': 'string'},
    },
    'required': ['board', 'dealer', 'vulnerability', 'players', 'hands', 'auction', 'tricks', 'notes'],
    'additionalProperties': False,
}

PROMPT = """This image shows a bridge deal - usually a screenshot of a BBO (Bridge Base Online)
table. Read it exactly and report it in the JSON format given.

- hands: for each seat N, E, S, W, the cards in each suit as a string of ranks, highest first,
  using A K Q J T 9 8 7 6 5 4 3 2 (write ten as T). An empty suit is "". If a hand is not shown,
  give null for it. Suits are spades, hearts, diamonds, clubs; take them from the suit symbols.
- dealer: the seat marked as dealer (on BBO, the board icon's marked side or the "D" label).
- vulnerability: None, NS, EW or Both. On BBO a vulnerable side is shown in red - the board
  icon's sides, or the seat headers above the auction.
- board: the board number, if shown.
- players: the name shown at each seat, or null.
- auction: every call shown, in order, starting with the dealer's: Pass as "P", double "X",
  redouble "XX", bids like "1C", "3N" (N for notrump). On BBO the auction table has a column
  per seat; the dealer's first call is the first non-empty cell. Empty list if there is none.
- tricks: declarer's tricks if a final result is shown, else null.
- notes: anything you could not read with confidence, or "".

Read card by card; do not guess cards that are not visible."""


def read_image(path, model=MODEL):
    """Ask Claude for the deal in `path`, as the schema above."""
    try:
        import anthropic
    except ImportError:
        sys.exit('Reading an image needs the Anthropic SDK: pip install anthropic')

    media_type = mimetypes.guess_type(path)[0] or 'image/png'
    if media_type not in ('image/png', 'image/jpeg', 'image/gif', 'image/webp'):
        sys.exit(f'{path}: not an image Claude can read ({media_type}); use PNG, JPEG, GIF or WebP')
    data = base64.standard_b64encode(Path(path).read_bytes()).decode('ascii')

    client = anthropic.Anthropic()
    try:
        # A policy decline (stop_reason "refusal") is retried on a fallback
        # model inside the same call rather than just stopping.
        response = client.beta.messages.create(
            model=model,
            max_tokens=16000,
            betas=['server-side-fallback-2026-07-01'],
            fallbacks='default',
            output_config={
                'effort': 'high',
                'format': {'type': 'json_schema', 'schema': DEAL_SCHEMA},
            },
            messages=[{
                'role': 'user',
                'content': [
                    {'type': 'image', 'source': {'type': 'base64', 'media_type': media_type, 'data': data}},
                    {'type': 'text', 'text': PROMPT},
                ],
            }],
        )
    except anthropic.AuthenticationError:
        sys.exit('The Anthropic API rejected the credentials: set ANTHROPIC_API_KEY')
    except anthropic.RateLimitError:
        sys.exit('Rate limited by the Anthropic API: try again shortly')
    except anthropic.APIStatusError as error:
        sys.exit(f'Anthropic API error {error.status_code}: {error.message}')
    except anthropic.APIConnectionError:
        sys.exit('Could not reach the Anthropic API: check the network')

    if response.stop_reason == 'refusal':
        sys.exit('Claude declined to read this image')
    if response.stop_reason == 'max_tokens':
        sys.exit('The answer was cut off; try again')
    text = next((block.text for block in response.content if block.type == 'text'), None)
    if text is None:
        sys.exit('No answer came back from the API')
    return json.loads(text)


# ------------------------------------------------------------- the checks

def normalise_holding(text):
    """'K 10 9 6' or 'k1096' -> 'KT96', highest first."""
    text = str(text or '').upper().replace('10', 'T')
    ranks = [c for c in text if c in RANKS]
    return ''.join(sorted(ranks, key=RANKS.index))


def normalise_call(call):
    c = str(call).strip().upper().rstrip('!').replace('NT', 'N')
    if c in ('P', 'PASS', '--', 'PA'):
        return 'P'
    if c in ('X', 'D', 'DBL', 'DB'):
        return 'X'
    if c in ('XX', 'R', 'RDBL', 'RD'):
        return 'XX'
    if len(c) == 2 and c[0] in '1234567' and c[1] in STRAINS:
        return c
    raise DealError(f'"{call}" is not a call')


def check_auction(calls):
    """Raise DealError at the first call that could not have been made."""
    last_bid, last_action, doubled = None, None, None
    for i, call in enumerate(calls):
        if call == 'P':
            pass
        elif call == 'X':
            if last_bid is None or doubled or (i - last_action) % 2 == 0:
                raise DealError(f'call {i + 1}: X is not legal here')
            doubled = 'X'
        elif call == 'XX':
            if doubled != 'X' or (i - last_action) % 2 == 0:
                raise DealError(f'call {i + 1}: XX is not legal here')
            doubled = 'XX'
        else:
            rank = (int(call[0]) - 1) * 5 + STRAINS.index(call[1])
            if last_bid is not None and rank <= last_bid:
                raise DealError(f'call {i + 1}: {call} is not higher than the last bid')
            last_bid, doubled = rank, None
        if call != 'P':
            last_action = i
        over = (len(calls[:i + 1]) >= 4 and calls[i - 2:i + 1] == ['P'] * 3
                and (last_bid is not None or i == 3))
        if over and i != len(calls) - 1:
            raise DealError(f'the auction was over after call {i + 1}, but more calls follow')


def normalise(deal):
    """Fill in and check a deal as read or written by hand; return it ready to write."""
    board = deal.get('board')
    board = int(board) if board not in (None, '') else None

    dealer = (deal.get('dealer') or '').strip().upper()[:1]
    if not dealer or dealer not in SEATS:      # '' is "in" every string
        if board is None:
            raise DealError('no dealer and no board number to work it out from')
        dealer = SEATS[(board - 1) % 4]

    vul = deal.get('vulnerability')
    vul = {'NONE': 'None', 'LOVE': 'None', '-': 'None', 'NS': 'NS', 'N-S': 'NS',
           'EW': 'EW', 'E-W': 'EW', 'BOTH': 'Both', 'ALL': 'Both'}.get(str(vul or '').upper())
    if vul is None:
        if board is None:
            raise DealError('no vulnerability and no board number to work it out from')
        vul = VUL_CYCLE[(board - 1) % 16]

    hands = {}
    for seat in SEATS:
        hand = (deal.get('hands') or {}).get(seat)
        hands[seat] = None if hand is None else {s: normalise_holding(hand.get(s, '')) for s in SUITS}

    missing = [seat for seat in SEATS if hands[seat] is None]
    if len(missing) > 1:
        raise DealError(f'hands missing for {", ".join(missing)}: only one can be worked out')
    if missing:
        # The fourth hand is the 13 cards nobody else holds.
        hands[missing[0]] = {
            s: ''.join(r for r in RANKS if not any(r in hands[o][s] for o in SEATS if o != missing[0]))
            for s in SUITS
        }

    seen = {}
    for seat in SEATS:
        count = sum(len(hands[seat][s]) for s in SUITS)
        if count != 13:
            raise DealError(f'{seat} has {count} cards, not 13: {format_hand(hands[seat])}')
        for s in SUITS:
            for r in hands[seat][s]:
                if s + r in seen:
                    raise DealError(f'{s}{r} is in both {seen[s + r]} and {seat}')
                seen[s + r] = seat

    auction = [normalise_call(c) for c in deal.get('auction') or []]
    check_auction(auction)

    tricks = deal.get('tricks')
    if tricks not in (None, ''):
        tricks = int(tricks)
        if not 0 <= tricks <= 13:
            raise DealError(f'tricks must be 0-13, not {tricks}')
    else:
        tricks = None

    players = {seat: ((deal.get('players') or {}).get(seat) or '').strip() for seat in SEATS}
    return {'board': board, 'dealer': dealer, 'vulnerability': vul, 'players': players,
            'hands': hands, 'auction': auction, 'tricks': tricks}


def format_hand(hand):
    return ' '.join(f'{s}:{hand[s] or "-"}' for s in SUITS)


# --------------------------------------------------------------- the .lin

def to_lin(deal):
    """A checked deal as one line of BBO .lin."""
    order = 'SWNE'                                        # how md| and pn| list seats
    digit = {'S': 1, 'W': 2, 'N': 3, 'E': 4}[deal['dealer']]
    hands = ','.join(''.join(s + deal['hands'][seat][s] for s in SUITS) for seat in order)
    names = ','.join(deal['players'][seat].replace(',', ' ').replace('|', ' ') for seat in order)
    vul = {'None': 'o', 'NS': 'n', 'EW': 'e', 'Both': 'b'}[deal['vulnerability']]
    title = f'Board {deal["board"]}' if deal['board'] is not None else 'Deal'

    parts = [f'pn|{names}|st||md|{digit}{hands}|rh||ah|{title}|sv|{vul}|']
    parts += [f'mb|{"p" if c == "P" else "d" if c == "X" else "r" if c == "XX" else c}|' for c in deal['auction']]
    if deal['tricks'] is not None:
        parts.append(f'mc|{deal["tricks"]}|')
    parts.append('pg||')
    return ''.join(parts) + '\n'


def describe(deal):
    """The deal as a short readable summary, to check against the picture."""
    lines = [f'Board {deal["board"] or "?"}, dealer {deal["dealer"]}, vul {deal["vulnerability"]}']
    for seat in SEATS:
        name = deal['players'][seat]
        lines.append(f'  {seat} {format_hand(deal["hands"][seat])}{"  (" + name + ")" if name else ""}')
    if deal['auction']:
        lines.append(f'  Auction from {deal["dealer"]}: {" ".join(deal["auction"])}')
    return '\n'.join(lines)


# ------------------------------------------------------------------ main

def main(argv=None):
    parser = argparse.ArgumentParser(description='Turn a picture of a bridge deal into a .lin file.')
    parser.add_argument('image', nargs='?', help='screenshot of the deal (PNG, JPEG, GIF or WebP)')
    parser.add_argument('-o', '--output', help='the .lin to write (default: next to the input)')
    parser.add_argument('--json', help='write from this deal JSON instead of reading an image')
    parser.add_argument('--json-out', help='also save the deal as read, as JSON, to correct by hand')
    parser.add_argument('--model', default=MODEL, help=f'Claude model to read the image (default {MODEL})')
    args = parser.parse_args(argv)

    if bool(args.image) == bool(args.json):
        parser.error('give an image, or --json with a deal file - one of the two')

    raw = json.loads(Path(args.json).read_text()) if args.json else read_image(args.image, args.model)
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(raw, indent=2) + '\n')

    try:
        deal = normalise(raw)
    except DealError as error:
        hint = '' if args.json_out else ' (rerun with --json-out deal.json to save what was read and fix it)'
        sys.exit(f'Cannot write a .lin: {error}{hint}')

    out = Path(args.output) if args.output else Path(args.image or args.json).with_suffix('.lin')
    out.write_text(to_lin(deal))
    print(describe(deal))
    if raw.get('notes'):
        print(f'  Note from the reading: {raw["notes"]}')
    print(f'Wrote {out}')


if __name__ == '__main__':
    main()
