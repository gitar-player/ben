import sys
from gevent import monkey
monkey.patch_all()

# Patching to suppress the warning about invalid HTTP versions
monkey.patch_all(warn_on_full_argv=False, warn_on_stopping=False)

from bottle import Bottle, run, static_file, redirect, template, request, response, HTTPError
import bottle
bottle.BaseRequest.MEMFILE_MAX = 5 * 1024 * 1024 

import shelve
import uuid
import json
import os
import argparse
import datetime
import numpy as np
from urllib.parse import parse_qs
from urllib.parse import quote
import re
import logging
from functools import wraps


app = Bottle()
script_dir = os.path.dirname(os.path.abspath(__file__))

# src/ is the parent of src/frontend; scoring lives there.
if os.path.dirname(script_dir) not in sys.path:
    sys.path.insert(0, os.path.dirname(script_dir))
import scoring

# Which page the "play" links point at. "bridge" is the original UI; "allwyn" is
# the rewritten one (ES modules, no jQuery, native dialogs). Both speak the same
# websocket protocol and share style.css, so the choice is only about markup and
# client code. Set with --ui or the BEN_UI environment variable.
UI_PAGES = {
    "bridge": "bridge.html",
    "allwyn": "allwyn.html",
}
DEFAULT_UI = "allwyn"
UI_PAGE = UI_PAGES[DEFAULT_UI]

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s | %(name)s |  %(message)s',
    datefmt='%Y-%m-%d'
    # format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    # datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger('appserver')

BUNDLE_TEMP_DIR = ''

try:
    if getattr(sys, 'frozen') and hasattr(sys, '_MEIPASS'):
        BUNDLE_TEMP_DIR = sys._MEIPASS
        FILES_DIR = "./BBA/CC/"
        #Modify template
        bottle.TEMPLATE_PATH.insert(0,BUNDLE_TEMP_DIR + '/views')
except:
    BUNDLE_TEMP_DIR= '' 
    # Directory containing the files
    FILES_DIR = "../../BBA/CC/"


# Get a list of filenames in the directory
filenames = [f for f in os.listdir(FILES_DIR) if os.path.isfile(os.path.join(FILES_DIR, f))]
file_map = {os.path.splitext(f)[0]: f for f in filenames}  # Remove extension but keep mapping
  
def extract_value(s: str) -> str:
    return s[s.index('"') + 1 : s.rindex('"')]

class TypeHand:
    def __init__(self):
        self.suit = [""] * 4

board = np.zeros((4, 4), dtype=int)
C_SPADES = 3
C_HEARTS = 2
C_DIAMONDS = 1
C_CLUBS = 0
C_NT = 4
C_NORTH = 0
C_EAST = 1
C_SOUTH = 2
C_WEST = 3
C_NONE = 0
C_WE = 1
C_NS = 2
C_BOTH = 3

board[C_NORTH, C_NONE] = 1
board[C_EAST, C_NS] = 2
board[C_SOUTH, C_WE] = 3
board[C_WEST, C_BOTH] = 4
board[C_NORTH, C_NS] = 5
board[C_EAST, C_WE] = 6
board[C_SOUTH, C_BOTH] = 7
board[C_WEST, C_NONE] = 8
board[C_NORTH, C_WE] = 9
board[C_EAST, C_BOTH] = 10
board[C_SOUTH, C_NONE] = 11
board[C_WEST, C_NS] = 12
board[C_NORTH, C_BOTH] = 13
board[C_EAST, C_NONE] = 14
board[C_SOUTH, C_NS] = 15
board[C_WEST, C_WE] = 16

def is_valid_deal_id(deal_id):
    # Check if the deal_id is a valid hexadecimal string or in the form 'xxx-Open' or 'xxx-Closed'
    return bool(re.match(r'^([0-9a-fA-F]{32}|[0-9]+-(Open|Closed))$', deal_id))

def hand_as_string(hand):
    s = ""
    for i in range(4):
        for j in range(4):
            s += hand[i].suit[3 - j]
            if j == 3:  # Checks if we've reached the last suit
                s += " "
            else:
                s += "."
    return s

def encode_board(hand, dealer, vulnerability, deal_number):
    board_extension = ((deal_number - 1) // 16) % 16
    str_Deal = format(board_extension, 'x') + format(dealer * 4 + vulnerability, 'x')
    encryption_byte = board[dealer,vulnerability]

    for j in range(1, 14): 
        sum_value = 0
        str_cards = "AKQJT98765432"[j - 1]
        for i in range(4):
            for player_index in range(4):
                if str_cards in hand[player_index].suit[i]:
                    sum_value += int(player_index * (4 ** i))
        # ---coding
        sum_value = encryption_byte ^ sum_value
        str_cards = format(sum_value, 'x')
        if len(str_cards) == 1:
            str_cards = "0" + str_cards
        str_Deal += str_cards.upper()

    return str_Deal.upper()  # Convert the entire string to uppercase for consistency with VBA output

def transform_hand(hands):
    hand = [TypeHand() for _ in range(4)]

    for i in range(4):
        suits = hands[i].split('.')
        hand[i].suit[C_CLUBS] = suits[3]
        hand[i].suit[C_DIAMONDS] = suits[2]
        hand[i].suit[C_HEARTS] = suits[1]
        hand[i].suit[C_SPADES] = suits[0]
    
    return hand

def decode_board(encoded_str_deal):
    # Initialize the hand
    hand = [TypeHand() for _ in range(4)]

    board_extension = int(encoded_str_deal[0], 16)
    number = int(encoded_str_deal[1], 16)
    dealer_i = number // 4
    vulnerable = number % 4
    deal_no = board_extension * 16 + board[dealer_i][vulnerable]
    encryption_byte = board[dealer_i][vulnerable]

    card_index = 2
    for j in range(1, 14):
        str_card = "AKQJT98765432"[j - 1]
        str_number = encoded_str_deal[card_index:card_index + 2]
        number = int(str_number, 16)
        number = encryption_byte ^ number
        lbloki = [0] * 4
        lbloki[0] = number % 4
        lbloki[1] = (number // 4) % 4
        lbloki[2] = (number // 16) % 4
        lbloki[3] = number // 64
        card_index += 2

        for i in range(4):
            k = lbloki[i]
            hand[k].suit[i] += str_card
    dealer = "NESW"[dealer_i]
    vulnerable = ['None', 'E-W', 'N-S', 'Both'][vulnerable]
    return hand, dealer, vulnerable, deal_no

def parse_lin(lin):
    rx_hand = r'S(?P<S>[2-9A,K,Q,J,T]*?)H(?P<H>[2-9A,K,Q,J,T]*?)D(?P<D>[2-9A,K,Q,J,T]*?)C(?P<C>[2-9A,K,Q,J,T]*?)$'

    lin_vuln = re.findall(r'sv\|(.)\|', lin)[0].upper()
    vuln = "None"
    if lin_vuln == 'N':
        vuln = "N-S"
    elif lin_vuln == 'E':
        vuln = "E-W"
    elif lin_vuln == 'B':
        vuln = "Both"

    lin_deal = re.findall(r'(?<=md\|)(.*?)(?=\|)', lin)[0]
    dealer = {'1': 'S', '2': 'W', '3': 'N', '4': 'E'}[lin_deal[0]]
    lin_hands = lin_deal[1:].split(',')
    hd_south = re.search(rx_hand, lin_hands[0].upper()).groupdict()
    hd_west = re.search(rx_hand, lin_hands[1].upper()).groupdict()
    hd_north = re.search(rx_hand, lin_hands[2].upper()).groupdict()

    if (len(lin_hands) == 4) and (len(lin_hands[3]) > 0):
        hd_east = re.search(rx_hand, lin_hands[3].upper()).groupdict()
    else:
        def seen_cards(suit):
            return set(hd_south[suit]) | set(hd_west[suit]) | set(hd_north[suit])

        hd_east = {suit: set('AKQJT98765432') - seen_cards(suit) for suit in 'SHDC'}

    def to_pbn(hd):
        # Sort cards within each suit by rank (A, K, Q, J, T, 9, 8, 7, 6, 5, 4, 3, 2)
        card_order = 'AKQJT98765432'
        sorted_suits = []
        for suit in 'SHDC':
            cards = list(hd[suit])
            # Sort cards according to card_order (high to low)
            sorted_cards = sorted(cards, key=lambda c: card_order.index(c) if c in card_order else len(card_order))
            sorted_suits.append(''.join(sorted_cards))
        return '.'.join(sorted_suits)

    hands = [to_pbn(hd) for hd in [hd_north, hd_east, hd_south, hd_west]]
    # Pattern to find "Board <number>" and extract the number
    pattern = r'Board (\d+)'

    # Using re.search to find the pattern in the text
    match = re.search(pattern, lin)

    if match:
        board_no = match.group(1)  # Extracting the matched board number
    else:
        board_no = ""

    return dealer, vuln, hands, board_no

def parse_bsol(url):
    query_params = parse_qs(url.split('?')[1])
    # Extract the required values
    board = query_params.get('board', [])[0]
    dealer = query_params.get('dealer', [])[0]
    vuln_str = query_params.get('vul', [])[0]
    vulnerable = {'NS': 'N-S', 'EW': 'E-W', 'All': 'Both'}.get(vuln_str, vuln_str)

    hands = []
    # Concatenate the values from North, South, East, and West
    hands.append(query_params.get('North', [])[0])
    hands.append(query_params.get('South', [])[0])
    hands.append(query_params.get('East', [])[0])
    hands.append(query_params.get('West', [])[0])

    hands = " ".join(hands)
    return dealer, vulnerable, hands, board
    
def parse_pbn(fin):
    for line in fin:
        if line.startswith('[Dealer'):
            dealer = extract_value(line)
        if line.startswith('[Vulnerable'):
            vuln_str = extract_value(line)
            vulnerable = {'NS': 'N-S', 'EW': 'E-W', 'All': 'Both'}.get(vuln_str, vuln_str)
        if line.startswith('[Board'):
            board = extract_value(line)
            if not board.isdigit():
                last_space_index = board.rfind(' ')
                board = board[last_space_index + 1:]
        if line.startswith('[Deal '):
            hands_pbn = extract_value(line)
            [seat, hands] = hands_pbn.split(':')
            hands_nesw = [''] * 4
            first_i = 'NESW'.index(seat)
            for hand_i, hand in enumerate(hands.split()):
                hands_nesw[(first_i + hand_i) % 4] = hand
        else:
            continue

    return dealer, vulnerable, " ".join(hands_nesw), board

def validate_suit(part):
    return part == '' or bool(re.match(r'\d|[TJQKA]', part))
 
def validdeal(board, direction):
    # Split the input string into individual deals
    hands = board.split()
    
    # Check if there are exactly 4 deals
    if len(hands) != 4:
        print("Not 4 hands", board)
        return None
    
    # Check each deal individually
    for hand in hands:
        suits = hand.split('.')
        if len(suits) != 4:
            print("Not 4 suits in ", hand)
            return None
        if len(hand) != 16:
            print("Not 13 cards ", hand)
            return None
        result =  all(validate_suit(p.strip()) for p in suits)
        if not result:
            print("Wrong format ", hand)
            return None

    # All checks passed, return the hands
    # print("Direction", direction)        
    if direction == "N":
        return hands
    if direction == "E":
        return [hands[3], hands[0], hands[1], hands[2]]
    if direction == "S":
        return [hands[2], hands[3], hands[0], hands[1]]
    if direction == "W":
        return [hands[1], hands[2], hands[3], hands[0]]
    return hands

# Logging hook for all requests
@app.hook('before_request')
def log_request():
    """Log incoming API requests"""
    method = request.method
    path = request.path
    query_string = request.query_string
    remote_addr = request.environ.get('REMOTE_ADDR', 'unknown')
    
    # Log request details
    log_msg = f"API | {method} : {path}"
    if query_string:
        log_msg += f", Query: {query_string}"
    # log_msg += f", IP: {remote_addr}"
    
    # For POST requests, log form data (excluding sensitive info)
    if method == 'POST':
        form_data = dict(request.forms)
        # Don't log full deal text to avoid cluttering logs
        if 'dealtext' in form_data:
            form_data['dealtext'] = f"[{len(form_data['dealtext'])} chars]"
        if 'dealpbn' in form_data:
            form_data['dealpbn'] = f"[{len(form_data['dealpbn'])} chars]"
        if 'dealbsol' in form_data:
            form_data['dealbsol'] = f"[{len(form_data['dealbsol'])} chars]"
        if 'deallin' in form_data:
            form_data['deallin'] = f"[{len(form_data['deallin'])} chars]"
        log_msg += f", Form Data: {form_data}"
    
    # For JSON requests, log JSON data
    if request.content_type and 'application/json' in request.content_type:
        try:
            json_data = request.json
            log_msg += f", JSON: {json.dumps(json_data, default=str)[:200]}"
        except:
            pass
    
    logger.info(log_msg)

@app.hook('after_request')
def log_response():
    """Log response status"""
    status = response.status_code
    logger.info(f"API Response | {request.path} : {status}")

@app.route('/robots.txt')
def robots():
    response.content_type = 'text/plain'
    return "User-agent: *\nAllow: /\nAllow: /home\nAllow: /play\nDisallow: /api\nDisallow: /gib\nDisallow: /bba\nDisallow: /autoplay\nDisallow: /submit\nDisallow: /error\nDisallow: /app/\n"

@app.route('/')
def index():
    return template('index.tpl')

@app.route('/error')
def error_page():
    error_message = request.query.message
    # Render your error page template here, passing error_message to the template
    return f"<h3>{error_message}</h3>"

@app.route('/submit', method="POST")
def index(): 
    url = None
    server = request.forms.get("server")
    north = request.forms.get('N')
    east = request.forms.get('E')
    south = request.forms.get('S')
    west = request.forms.get('W')    
    human = request.forms.get('H')    
    autocomplete = request.forms.get('A')
    name = request.forms.get('name')
    timeout = request.forms.get('T')
    cont = request.forms.get('C')
    rotate = request.forms.get('R')
    visible = request.forms.get('V')
    matchpoint = request.forms.get('M')
    play = request.forms.get('play')
    player = ""
    if north: player += "&N=x"
    if east: player += "&E=x"
    if south: player += "&S=x"
    if west: player += "&W=x"
    if human: player += "&H=x"
    if autocomplete: player += "&A=x"
    if name: player += f"&name={name}"
    if timeout: player += f"&T={timeout}"
    if cont: player += "&C=x"
    if rotate: player += "&R=x"
    if visible: player += "&V=x"
    if matchpoint: player += "&M=x"
    board_no = request.forms.get('board')
    
    dealtext = request.forms.get('dealtext')
    if dealtext:
        dealer = request.forms.get('dealer')
        vulnerable = request.forms.get('vulnerable')
        direction = "N"
        dealtext = dealtext.upper().split(":")
        if len(dealtext) == 2:
            direction = dealtext[0][0]
            dealtext = dealtext[1] 
        else:
            dealtext = dealtext[0] 

        deal = validdeal(dealtext, direction)

        if deal == None:
            error_message = f'Error parsing deal-input.'
            print(error_message)
            print(dealtext)
            encoded_error_message = quote(error_message)
            redirect(f'/error?message={encoded_error_message}')

        deal = " ".join(deal)
        print(deal)
        url = f"/app/{UI_PAGE}?deal=(%27{deal}%27, %27{dealer} {vulnerable}%27){player}&board_no={board_no}&server={server}" + (f"&play={play}" if play else "")
    
    dealpbn = request.forms.get('dealpbn')
    if dealpbn:
        try:
            dealpbn = request.forms.get('dealpbn')
            dealer, vulnerable, deal, board_no = parse_pbn(dealpbn.splitlines())
            print(deal)
            url = f"/app/{UI_PAGE}?deal=(%27{deal}%27, %27{dealer} {vulnerable}%27){player}&board_no={board_no}&server={server}" + (f"&play={play}" if play else "")
        except Exception as e:
            error_message = f'Error parsing PBN-input. {e}'
            print(error_message)
            print(dealpbn)
            encoded_error_message = quote(error_message)
            redirect(f'/error?message={encoded_error_message}')

    dealbsol = request.forms.get('dealbsol')
    if dealbsol:
        dealbsol = request.forms.get('dealbsol')
        dealer, vulnerable, deal, board_no = parse_bsol(dealbsol)
        print(deal)
        url = f"/app/{UI_PAGE}?deal=(%27{deal}%27, %27{dealer} {vulnerable}%27){player}&board_no={board_no}&server={server}" + (f"&play={play}" if play else "")

    deallin = request.forms.get('deallin')
    if deallin:
        if "?" in deallin:
            query_params = deallin.split('?')
            deallin = parse_qs(query_params[-1])
            deallin = deallin.get('lin', [None])[0]
        else:
            if "lin=" in deallin:
                deallin = deallin.split("lin=")[-1]
        dealer, vulnerable, deal, board_no = parse_lin(deallin)
        try:
            dealer, vulnerable, deal, board_no = parse_lin(deallin)
        except Exception as e:
            error_message = f'Error parsing LIN-input. {e}'
            print(error_message)
            print(deallin)
            encoded_error_message = quote(error_message)
            redirect(f'/error?message={encoded_error_message}')

        deal = " ".join(deal)
        print(deal)
        url = f"/app/{UI_PAGE}?deal=(%27{deal}%27, %27{dealer} {vulnerable}%27){player}&board_no={board_no}&server={server}" + (f"&play={play}" if play else "")

    dealbba = request.forms.get('dealbba')
    if dealbba:
        hand, dealer, vulnerable, board_no = decode_board(dealbba)
        deal_as_str = hand_as_string(hand)
        url = f"/app/{UI_PAGE}?deal=(%27{deal_as_str}%27, %27{dealer} {vulnerable}%27){player}&board_no={board_no}&server={server}" + (f"&play={play}" if play else "")
    if url:
        redirect(url)
    else:
        board_no = request.forms.get('board')
        redirect(f"/app/{UI_PAGE}?board_no={board_no}{player}&server={server}" + (f"&play={play}" if play else ""))

def read_deals():
    deals = []
    try:
        with shelve.open(DB_NAME, flag='r') as db:
            # Try to get all items at once first
            try:
                deal_items = sorted(list(db.items()), key=lambda x: x[1].get('timestamp', 0), reverse=True)
            except (SystemError, ValueError, KeyError) as e:
                # Database might be corrupted, try reading keys one by one
                logger.warning(f"Database corruption detected, attempting recovery: {e}")
                deal_items = []
                try:
                    # Try to read each key individually
                    for key in list(db.keys()):
                        try:
                            deal = db[key]
                            if isinstance(deal, dict) and 'timestamp' in deal:
                                deal_items.append((key, deal))
                        except (SystemError, ValueError, KeyError) as key_error:
                            logger.warning(f"Skipping corrupted deal {key}: {key_error}")
                            continue
                    # Sort the recovered items
                    deal_items = sorted(deal_items, key=lambda x: x[1].get('timestamp', 0), reverse=True)
                except Exception as recovery_error:
                    logger.error(f"Failed to recover deals from database: {recovery_error}")
                    return deals  # Return empty list if recovery fails
            
            for deal_id, deal in deal_items:
                board_no_ref = ""
                board_no_index = ""
                if 'feedback' in deal: feedback = deal['feedback']
                else: feedback = ""
                if 'quality' in deal: quality = deal['quality']
                else: quality = 'ok'
                if 'board_number' in deal and deal['board_number'] is not None:
                    board_no_ref = f"&board_number={deal['board_number']}"
                    board_no_index = f"Board:{deal['board_number']}"
                vulnerable = C_NONE
                if (deal["vuln_ns"]) and (deal["vuln_ew"]): vulnerable = C_BOTH
                else:
                    if deal["vuln_ns"]: vulnerable = C_NS
                    if deal["vuln_ew"]: vulnerable = C_WE
                encoded_str_deal = encode_board(transform_hand(deal["hands"].split(" ")), deal["dealer"], vulnerable, int(deal['board_number']) if deal['board_number'] is not None else 0)                
                # Trick winners are relative to declarer so 1 and 3 are declarer and dummy
                tricks = len(list(filter(lambda x: x % 2 == 1, deal['trick_winners'])))

                if 'claimed' in deal:
                    if 'claimedbydeclarer' in deal and deal['claimedbydeclarer']:
                        tricks += deal['claimed']
                    else:
                        tricks += 13 - len(deal['trick_winners'])-deal['claimed']
                
                if "bidding_only" in deal and deal["bidding_only"]:
                    tricks = ""

                if deal['contract'] is not None:
                    deals.append({
                        'board_no_index': board_no_index,
                        'deal_id': deal_id,
                        'board_no_ref': board_no_ref,
                        'contract': deal['contract'],
                        'trick_winners_count': tricks,
                        'delete_url': f"/api/delete/deal/{deal_id}",
                        'bba': encoded_str_deal,
                        'feedback':feedback,
                        'quality': quality
                    })
                else:
                    deals.append({
                        'board_no_index': board_no_index,
                        'deal_id': deal_id,
                        'board_no_ref': board_no_ref,
                        'contract': "All Pass",
                        'delete_url': f"/api/delete/deal/{deal_id}",
                        'bba': encoded_str_deal,
                        'feedback':feedback,
                        'quality': quality
                    })
    except (SystemError, ValueError, OSError, KeyError) as e:
        logger.error(f"Error reading deals from database {DB_NAME}: {e}")
        logger.error("Database may be corrupted. Consider backing up and recreating the database.")
        # Return empty list to allow the page to load
        return []
    except Exception as e:
        logger.error(f"Unexpected error reading deals: {e}", exc_info=True)
        return []
    
    return deals

@app.route('/home')
def home():
    deals = read_deals()
    return template('home.tpl', deals=deals, play=False)

@app.route('/play')
def home():
    deals = read_deals()
    return template('home.tpl', deals=deals, play=True)

@app.route('/app/<filename>')
def frontend(filename):
    if '?' in filename:
        filename = filename[:filename.index('?')]

    file_path = os.path.join(script_dir, '')    
    served = static_file(filename, root=file_path)
    # Without Cache-Control a browser applies heuristic freshness and may reuse
    # a stale copy without asking, which shows up as an edited page half
    # updating: new HTML with the previous JavaScript still running behind it.
    # "no-cache" means revalidate every time - with the ETag already sent that
    # is a 304 and no body, so it costs almost nothing on a local server.
    served.set_header('Cache-Control', 'no-cache')
    return served

# Deal files under Boards/ - .lin, .pbn and BBO Extractor .csv - so a link
# can open allwyn-api.html on one too big to carry in the URL itself
# (allwyn-api.html?file=/boards/Allwyn/WeeklyFree.csv). Read only, and
# static_file keeps requests inside the folder.
BOARDS_DIR = os.path.abspath(os.path.join(script_dir, '..', '..', 'Boards'))

@app.route('/boards/<path:path>')
def boards_file(path):
    if os.path.splitext(path)[1].lower() not in ('.lin', '.pbn', '.csv'):
        raise HTTPError(404, 'Not a deal file')
    served = static_file(path, root=BOARDS_DIR, mimetype='text/plain', charset='utf-8')
    served.set_header('Cache-Control', 'no-cache')
    return served

@app.route('/favicon.ico')
def frontend():
    filename = 'favicon.ico'
    file_path = os.path.join(script_dir, '')    
    served = static_file(filename, root=file_path)
    # Without Cache-Control a browser applies heuristic freshness and may reuse
    # a stale copy without asking, which shows up as an edited page half
    # updating: new HTML with the previous JavaScript still running behind it.
    # "no-cache" means revalidate every time - with the ETag already sent that
    # is a 304 and no body, so it costs almost nothing on a local server.
    served.set_header('Cache-Control', 'no-cache')
    return served

@app.route('/api')
def index():
    return template('api.tpl')

@app.route('/gib')
def index():
    return template('gib.tpl')

@app.route('/bba')
def index():
    return template('bba.tpl', file_map=file_map)

@app.route('/autoplay')
def autoplay_page():
    return template('autoplay.tpl')

@app.route('/api/score')
def score_deal():
    """Score a contract with src/scoring.py.

    Only needed for a claimed or conceded deal: game.py leaves the score out of
    the deal record there, because an accepted claim returns from play() before
    tricks_taken is assigned and the count it would score from is still 0. The
    browser knows the real trick count, so it asks here rather than
    reimplementing the scoring table in JavaScript. Remove once the engine
    scores a claimed deal itself.

    /api/score?contract=4HS&vul=1&tricks=11 -> {"score": 650, ...}
    where score is from North-South's side, as game.py reports it.
    """
    contract = (request.query.get('contract') or '').upper()
    if not re.match(r'^[1-7][CDHSN](XX|X)?[NESW]$', contract):
        raise HTTPError(400, 'contract must look like 4HS, 3NN or 7SXXW')
    try:
        tricks = int(request.query.get('tricks', ''))
        vulnerable = request.query.get('vul', '0') in ('1', 'true', 'True')
    except ValueError:
        raise HTTPError(400, 'tricks must be a number')
    if not 0 <= tricks <= 13:
        raise HTTPError(400, 'tricks must be between 0 and 13')

    declarer_score = scoring.score(contract, vulnerable, tricks)
    declarer_is_ns = contract[-1] in ('N', 'S')

    response.content_type = 'application/json'
    return json.dumps({
        'contract': contract,
        'tricks': tricks,
        'vulnerable': vulnerable,
        'declarer_score': declarer_score,
        'score': declarer_score if declarer_is_ns else -declarer_score,
    })

@app.route('/api/deals/<deal_id>')
def deal_data(deal_id):
    logger.info(f"GET /api/deals/{deal_id}")
    print("Getting:", deal_id)
    try:
        db = shelve.open(DB_NAME)
        deal = db[deal_id]
        db.close()
        logger.info(f"Successfully retrieved deal {deal_id}")
        return json.dumps(deal)
    except KeyError:
        logger.warning(f"Deal not found: {deal_id}")
        print("Deal not found")
        raise HTTPError(404, "Deal not found")

@app.route('/api/delete/deal/<deal_id>')
def delete_deal(deal_id):
    logger.info(f"DELETE /api/delete/deal/{deal_id}")
    print("Deleting:", deal_id)
    if not is_valid_deal_id(deal_id):
        logger.warning(f"Invalid deal ID: {deal_id}")
        print("Invalid deal ID")
        raise HTTPError(400, "Invalid deal ID")
    if host != "localhost":
        logger.warning(f"Unauthorized delete attempt from {host}")
        print("Port not valid")
        raise HTTPError(401, f"Not Auth {host}")
    try:
        db = shelve.open(DB_NAME)
        db.pop(deal_id)
        db.close()
        logger.info(f"Successfully deleted deal {deal_id}")
        print("Returning to home")

        # Get the referrer URL to redirect back to the same page
        referrer = request.headers.get('Referer')
        if referrer:
            print("Redirecting to referrer:", referrer)
            return redirect(referrer)
        else:
            print("No referrer found, redirecting to default /home")
            return redirect('/home')  # Default fallback
    except KeyError:
        logger.warning(f"Deal not found for deletion: {deal_id}")
        print("Deal not found")
        raise HTTPError(404, "Deal not found")

@app.route('/api/save/deal', method='POST')
def save_deal():
    logger.info("POST /api/save/deal")
    data_dict = request.json  # Get JSON data from the request body
    if data_dict:
        deal_id = uuid.uuid4().hex
        # Log deal info without full details
        contract = data_dict.get('contract', 'Unknown')
        board_no = data_dict.get('board_number', 'Unknown')
        logger.info(f"Saving deal - ID: {deal_id}, Contract: {contract}, Board: {board_no}")
        
        db = shelve.open(DB_NAME)
        db[deal_id] = data_dict
        db.close()
        logger.info(f"Successfully saved deal {deal_id}")
        response.status = 200  # HTTP status code: 200 OK
        response.headers['Content-Type'] = 'application/json'  # Set response content type
        return json.dumps({'message': 'Deal saved successfully'})
    else:
        logger.warning("Invalid data received in save_deal")
        print("Invalid data received")
        raise HTTPError(400, "Invalid data received")
    
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Appserver")
    if "frontend" in script_dir:
        DB_NAME = os.path.abspath(os.path.join(os.getcwd(), "../gamedb"))
    else:
        DB_NAME = os.path.abspath(os.path.join(os.getcwd(), "gamedb"))
    parser.add_argument("--host", default="localhost", help="Hostname for appserver")
    parser.add_argument("--port", type=int, default=8080, help="Port for appserver")
    parser.add_argument("--db", default=DB_NAME, help="Db for appserver")
    parser.add_argument("--ui", default=os.environ.get("BEN_UI", DEFAULT_UI), choices=sorted(UI_PAGES),
                        help="Which play UI to serve links to (default: %(default)s, or set BEN_UI)")

    args = parser.parse_args()

    DB_NAME =  args.db
    print("Reading deals from: "+DB_NAME)

    UI_PAGE = UI_PAGES[args.ui]
    print(f"Play UI: {args.ui} ({UI_PAGE})", flush=True)

    host = args.host
    port = args.port

    # Start the server
    run(app, host=host, port=port, server='gevent', log=None)    

