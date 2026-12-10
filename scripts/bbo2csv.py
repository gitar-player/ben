#!/usr/bin/env python3
"""
Download a BBO tournament's results - every table of every board - as a CSV
in the layout BBO Extractor writes (the #TravellerLines export), which the
allwyn-api.html play page reads to compare your result with the field.

    python scripts/bbo2csv.py 'https://www.bridgebase.com/myhands/hands.php?tourney=SB%3Aiit_bombay-1796694129-&username=iit_bombay'
    python scripts/bbo2csv.py SB:iit_bombay-1796694129 -o Boards/Allwyn/WeeklyFree.csv

The tournament can be given as a myhands "hands.php?tourney=..." link, a
"tview.php?t=..." results link, or the bare id ("SB:name-1796694129").

Logs in to BBO with BBO_USERNAME and BBO_PASSWORD, from the environment or
from the .env file at the repository root. They are sent only to
bridgebase.com and never printed or saved. Hand records are only available
for tournaments the account played in, for about 60 days.

What it reads:
  - hands.php?tourney=...    the boards of the tournament
  - hands.php?traveller=...  per board: every table's players, result, score,
                             percentage and the full hand record (LIN)
  - tview.php?t=...          title, host, tables, ranking and strata
"""

from __future__ import annotations

import argparse
import html
import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import requests

REPO = Path(__file__).resolve().parent.parent
BBO = 'https://www.bridgebase.com'
TVIEW = 'https://webutil.bridgebase.com/v2/tview.php'
PAUSE = 0.5  # seconds between page loads, to go easy on BBO

SUITS = {'\u2660': 'S', '\u2665': 'H', '\u2666': 'D', '\u2663': 'C'}
LIN_SEATS = 'SWNE'  # order of the names in a LIN pn| tag


class BboError(Exception):
    pass


# --------------------------------------------------------------- credentials

def credentials() -> tuple[str, str]:
    """BBO_USERNAME and BBO_PASSWORD from the environment, else from .env."""
    values = {k: os.environ.get(k, '') for k in ('BBO_USERNAME', 'BBO_PASSWORD')}
    env_file = REPO / '.env'
    if not all(values.values()) and env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, value = line.split('=', 1)
            key = key.strip().removeprefix('export ').strip()
            if key in values and not values[key]:
                values[key] = value.strip().strip('"\'')
    if not all(values.values()):
        raise BboError('Set BBO_USERNAME and BBO_PASSWORD in the environment or in .env')
    return values['BBO_USERNAME'], values['BBO_PASSWORD']


# --------------------------------------------------------------- tournament id

def tournament_id(text: str) -> tuple[str, str | None]:
    """
    ("SB:name-1796694129", "name") from a myhands link, a tview link or a bare
    id. The second value is the username in the link, when there is one.
    """
    text = text.strip()
    if '://' in text:
        query = parse_qs(urlparse(text).query)
        tid = (query.get('tourney') or query.get('t') or query.get('traveller') or [''])[0]
        user = (query.get('username') or query.get('u') or [None])[0]
    else:
        tid, user = unquote(text), None
    # "SB:name-1796694129", maybe with a trailing "-" (myhands) or "-<board>" (a traveller).
    match = re.fullmatch(r'([A-Za-z0-9]+:\S+?-\d{6,})(?:-\d{0,3})?', tid)
    if not match:
        raise BboError(f'Not a BBO tournament link or id: {text}')
    return match.group(1), user


# --------------------------------------------------------------- session

class Bbo:
    def __init__(self, verbose: bool = True):
        self.http = requests.Session()
        self.http.headers['User-Agent'] = 'Mozilla/5.0 (bbo2csv)'
        self.verbose = verbose
        self.loads = 0

    def log(self, text: str):
        if self.verbose:
            print(text, file=sys.stderr)

    def _request(self, method: str, url: str, **kwargs) -> requests.Response:
        if self.loads:
            time.sleep(PAUSE)
        self.loads += 1
        response = self.http.request(method, url, timeout=30, **kwargs)
        response.raise_for_status()
        return response

    def page(self, url: str) -> str:
        """A myhands page, logging in and answering the timezone form on the way."""
        response = self._request('GET', url)
        if 'name="password"' in response.text:
            response = self._login(response)
        if 'name="tz_form"' in response.text:
            response = self._timezone(response)
        if 'name="password"' in response.text:
            raise BboError('BBO login failed: check BBO_USERNAME and BBO_PASSWORD')
        return response.text

    def _login(self, response: requests.Response) -> requests.Response:
        username, password = credentials()
        target = re.search(r'name="t" value="([^"]*)"', response.text)
        self.log('Logging in to BBO')
        response = self._request('POST', response.url, data={
            't': html.unescape(target.group(1)) if target else '',
            'count': '1', 'username': username, 'password': password,
            'submit': 'Login', 'keep': 'on',
        })
        if 'name="password"' in response.text:
            reason = 'incorrect username or password' if 'incorrect' in response.text else 'login refused'
            raise BboError(f'BBO login failed ({reason}): check BBO_USERNAME and BBO_PASSWORD')
        return response

    def _timezone(self, response: requests.Response) -> requests.Response:
        # The page asks the browser for its timezone; times are then local.
        action = html.unescape(re.search(r'action="([^"]+)"', response.text).group(1))
        offset = -time.localtime().tm_gmtoff // 60  # as JavaScript's getTimezoneOffset()
        return self._request('POST', BBO + action, data={'offset': str(offset)})


# --------------------------------------------------------------- page parsing

def text_of(fragment: str) -> str:
    fragment = re.sub(r'<[^>]+>', '', fragment)
    return re.sub(r'\s+', ' ', html.unescape(fragment)).strip()


@dataclass
class Table:
    board: int
    north: str
    south: str
    east: str
    west: str
    result: str          # "4DE-1", "3SxE-2", "PASS"
    contract: str        # "4D", "3Sx", "PASS"
    declarer: str        # "E", or "" when passed out
    tricks: int | None
    lead: str            # "KC" - rank then suit, as BBO Extractor writes it
    score: int           # North-South's
    percent: str         # "85.71%", as BBO shows it
    lin: str
    raw: str = ''        # the hand record as the page encodes it
    when: str = ''


@dataclass
class Tournament:
    tid: str
    username: str
    title: str = ''
    host: str = ''
    tables: int = 0
    ranking: list[dict] = field(default_factory=list)   # {name, score, stratum}
    boards: list[int] = field(default_factory=list)
    travellers: dict[int, list[Table]] = field(default_factory=dict)


def parse_tourney_page(page: str) -> tuple[list[int], str]:
    """The board numbers with a traveller, and the title from the summary row."""
    boards = [int(n) for n in re.findall(r'hands\.php\?traveller=[^"&]*-(\d+)(?:&|&amp;|")', page)]
    summary = re.search(r'<tr class="tourneySummary">([\s\S]*?)</tr>', page)
    title = ''
    if summary:
        cells = re.findall(r'<td[^>]*>([\s\S]*?)</td>', summary.group(1))
        title = text_of(cells[0]) if cells else ''
    return sorted(set(boards)), title


def parse_result(text: str) -> tuple[str, str, str, int | None]:
    """("4DE-1", "4D", "E", 9) from BBO's "4♦E-1"; passed out gives ("PASS", "PASS", "", None)."""
    for pip, letter in SUITS.items():
        text = text.replace(pip, letter)
    text = text.replace(' ', '')
    match = re.fullmatch(r'([1-7])(NT|N|[SHDC])(xx|x|XX|X)?([NESW])(=|[+-]\d+)', text)
    if not match:
        if re.fullmatch(r'(?i)pass(ed)?(out)?|p|-', text):
            return 'PASS', 'PASS', '', None
        raise BboError(f'Cannot read the result "{text}"')
    level, strain, doubling, declarer, made = match.groups()
    strain = 'N' if strain.startswith('N') else strain
    doubling = (doubling or '').lower()
    over = 0 if made == '=' else int(made)
    contract = f'{level}{strain}{doubling}'
    return f'{contract}{declarer}{made}', contract, declarer, int(level) + 6 + over


def lead_of(lin: str) -> str:
    card = re.search(r'(?:^|\|)pc\|([SHDCshdc])([2-9TJQKAtjqka])', lin)
    return f'{card.group(2).upper()}{card.group(1).upper()}' if card else ''


def parse_traveller(page: str, board: int) -> list[Table]:
    tables = []
    for row in re.findall(r'<tr class="(?:tourney|highlight)">([\s\S]*?)</tr>', page):
        cells = dict()
        for cls, content in re.findall(r'<td class="(\w+)"[^>]*>([\s\S]*?)</td>', row):
            # Negative scores (your own row, at least) come as class "negscore".
            cells.setdefault('score' if cls == 'negscore' else cls, []).append(content)
        if 'result' not in cells:
            continue
        lin_match = re.search(r"hv_popuplin\('([^']*)'\)", row)
        if not lin_match:
            raise BboError(f'Board {board}: a traveller row has no hand record')
        raw = lin_match.group(1)  # BBO's own encoding: '|' as %7C, names raw
        lin = unquote(raw)
        names = re.search(r'(?:^|\|)pn\|([^|]*)', lin)
        names = (names.group(1).split(',') if names else []) + [''] * 4
        by_seat = {LIN_SEATS[i]: names[i] for i in range(4)}
        result, contract, declarer, tricks = parse_result(text_of(cells['result'][0]))
        scores = [text_of(c) for c in cells.get('score', [])]
        when = re.search(r'<td>(\d{4}-\d\d-\d\d \d\d:\d\d)</td>', row)
        tables.append(Table(
            board=board,
            north=by_seat['N'] or text_of(cells['north'][0]),
            south=by_seat['S'] or text_of(cells['south'][0]),
            east=by_seat['E'] or text_of(cells['east'][0]),
            west=by_seat['W'] or text_of(cells['west'][0]),
            result=result, contract=contract, declarer=declarer, tricks=tricks,
            lead=lead_of(lin),
            score=int(scores[0]) if scores and re.fullmatch(r'-?\d+', scores[0]) else 0,
            percent=scores[1] if len(scores) > 1 else '',
            lin=lin, raw=raw, when=when.group(1) if when else '',
        ))
    if not tables:
        raise BboError(f'Board {board}: no tables on the traveller')
    return tables


def parse_tview(page: str) -> dict:
    info = {}
    for label, value in re.findall(r'<td class="bbo_tll"[^>]*>([^<]*)</td><td class="bbo_tlv[^"]*">([\s\S]*?)</td>', page):
        info[label.strip().lower()] = text_of(value)
    strata = []
    header = re.search(r"class='rank'>Rank<br>([\s\S]*?)</table>", page)
    if header:
        strata = [text_of(c) for c in re.findall(r'<td[^>]*>([\s\S]*?)</td>', header.group(1))]
    ranking = []
    # One row per player - class odd, even, or highlight for your own - each
    # with a little table of ranks, one cell per stratum.
    for row in re.split(r"<tr class='(?:odd|even|highlight)'[^>]*>", page)[1:]:
        name = re.search(r"<td class='username'>([\s\S]*?)</td>", row)
        score = re.search(r"<td class='username'>[\s\S]*?</td>\s*<td>([\s\S]*?)</td>", row)
        ranks = re.search(r"<td class='rank'\s*>([\s\S]*?)</table>", row)
        if not (name and score):
            continue
        ranked = [text_of(c) for c in re.findall(r'<td[^>]*>([\s\S]*?)</td>', ranks.group(1))] if ranks else []
        # A player is in the lowest stratum they are ranked in (A is everyone).
        stratum = ''
        for letter, rank in zip(strata, ranked):
            if rank:
                stratum = letter
        ranking.append({'name': text_of(name.group(1)), 'score': text_of(score.group(1)), 'stratum': stratum})
    info['ranking'] = ranking
    return info


# --------------------------------------------------------------- download

def download(link: str, verbose: bool = True) -> Tournament:
    tid, user = tournament_id(link)
    bbo = Bbo(verbose)
    username = user or credentials()[0]
    tour = Tournament(tid=tid, username=username)

    bbo.log(f'Tournament {tid}')
    page = bbo.page(f'{BBO}/myhands/hands.php?tourney={quote(tid, safe="")}-&username={quote(username)}')
    tour.boards, tour.title = parse_tourney_page(page)
    if not tour.boards:
        raise BboError(f'No boards found for {tid} (played by {username}?) - '
                       'BBO keeps hand records for about 60 days')

    for board in tour.boards:
        page = bbo.page(f'{BBO}/myhands/hands.php?traveller={quote(tid, safe="")}-{board}&username={quote(username)}')
        tour.travellers[board] = parse_traveller(page, board)
        bbo.log(f'  board {board}: {len(tour.travellers[board])} tables')

    info = parse_tview(bbo.page(f'{TVIEW}?t={quote(tid, safe="")}&u={quote(username)}'))
    tour.title = info.get('title') or tour.title
    tour.host = info.get('host', '')
    tour.tables = int(info['tables']) if info.get('tables', '').isdigit() else \
        max(len(t) for t in tour.travellers.values())
    tour.ranking = info['ranking']
    return tour


# --------------------------------------------------------------- matchpoints and CSV

def matchpoints(score: int, others: list[int]) -> int:
    return sum(2 if score > o else 1 if score == o else 0 for o in others)


def csv_cell(value) -> str:
    text = '' if value is None else str(value)
    return f'"{text.replace(chr(34), chr(34) * 2)}"' if re.search(r'[",\n]', text) else text


def playdata(raw: str, percent: str) -> str:
    """
    The hand record as BBO Extractor stores it: BBO's encoding of it with the
    '|' separators decoded, framed by qx|| ... pg||, with the percentage.
    """
    record = raw.replace('%7C', '|').replace('%7c', '|')
    if not record.endswith('|'):
        record += '|'
    return f'qx||{record}' + (f'zz|{quote(percent)}|' if percent else '') + 'pg||'


def to_csv(tour: Tournament) -> str:
    scoring = 'MATCH_POINTS'
    if any(t.percent and not t.percent.endswith('%') for ts in tour.travellers.values() for t in ts):
        scoring = 'IMPS'
    pairs = any('+' in r['name'] for r in tour.ranking)
    when = next((t.when for ts in tour.travellers.values() for t in ts if t.when), '')
    date = when[:10]
    url = f'{TVIEW}?t={quote(tid := tour.tid, safe="")}'

    # Player numbers: ranked players by rank, then the rest (robots) in the
    # order they first sit down, board by board, N S E W.
    number = {r['name']: i + 1 for i, r in enumerate(tour.ranking)}
    unranked = []
    played: dict[str, int] = {}
    for board in tour.boards:
        for t in tour.travellers[board]:
            for name in (t.north, t.south, t.east, t.west):
                played[name] = played.get(name, 0) + 1
                if name not in number:
                    number[name] = len(number) + 1
                    unranked.append(name)

    lines = [
        '#ProgramName,bbo2csv (BBO Extractor layout)',
        '#Version,1.0',
        f'#Title,{csv_cell(tour.title)}',
        f'#Host,{csv_cell(tour.host.upper())}',
        f'#Tables,{tour.tables}',
        f'#BoardCount,{len(tour.boards)}',
        f'#Tournament,{quote(tid, safe="")},{url}',
        f'#Date,{date},Date:{date}',
        f'#EventType,{"PAIRS" if pairs else "INDIVIDUAL"}',
        f'#ScoringType,{scoring}',
        '#Ranking,All Players,0,Both',
        '#Rank,Name,Score,pair,ID1,ID2,BBO Pts,Section,Stratum',
    ]
    for i, r in enumerate(tour.ranking):
        lines.append(','.join(csv_cell(v) for v in
                              (i + 1, r['name'], r['score'], number[r['name']], '', '', '', 0, r['stratum'])))

    lines += ['#TravellerLines',
              '#Board,North,South,East,West,Result,Contract,Declarer,Tricks,Lead,Score,Percent,'
              'nsMpts,ewMpts,calcPercent,nplayer,splayer,eplayer,wplayer,section,playdata']
    for board in tour.boards:
        tables = tour.travellers[board]
        top = 2 * (len(tables) - 1)
        for t in tables:
            others = [o.score for o in tables if o is not t]
            ns = matchpoints(t.score, others)
            pct = f'{100 * ns / top:.2f}' if top else ''
            lines.append(','.join(csv_cell(v) for v in (
                board, t.north, t.south, t.east, t.west, t.result, t.contract, t.declarer,
                '' if t.tricks is None else t.tricks, t.lead, t.score, t.percent,
                ns, top - ns, pct,
                number[t.north], number[t.south], number[t.east], number[t.west], '',
                playdata(t.raw or quote(t.lin, safe='|,'), t.percent),
            )))

    lines += ['#RankedPlayers', '#Name,Number,Played']
    lines += [f'{csv_cell(r["name"])},{number[r["name"]]},{played.get(r["name"], 0)}' for r in tour.ranking]
    lines += ['#UnrankedPlayers', '#Name,Number,Played']
    lines += [f'{csv_cell(name)},{number[name]},{played[name]}' for name in unranked]
    return '\n'.join(lines) + '\n'


# --------------------------------------------------------------- main

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0],
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('tournament', help='myhands or tview link, or a tournament id (SB:name-1796694129)')
    parser.add_argument('-o', '--output', help='CSV file to write (default: Boards/<title or id>.csv)')
    parser.add_argument('-q', '--quiet', action='store_true', help='no progress messages')
    args = parser.parse_args(argv)
    try:
        tour = download(args.tournament, verbose=not args.quiet)
    except (BboError, requests.RequestException) as error:
        print(f'bbo2csv: {error}', file=sys.stderr)
        return 1
    output = Path(args.output) if args.output else \
        REPO / 'Boards' / (re.sub(r'[^\w.-]+', '_', tour.tid.replace(':', '_')) + '.csv')
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(to_csv(tour))
    tables = sum(len(t) for t in tour.travellers.values())
    print(f'Wrote {output} - {tour.title}: {len(tour.boards)} boards, {tables} table results',
          file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
