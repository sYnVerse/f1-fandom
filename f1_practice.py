#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import time
from urllib.parse import urlparse
import pandas as pd
import requests
from bs4 import BeautifulSoup
import pyergast as f1

RACE_ID_MAPPING = {
    'hungaroring': '1266',      # Hungarian GP
    'silverstone': '1267',      # British GP
    'monaco': '1268',           # Monaco GP
    'spa': '1269',              # Belgian GP
    'monza': '1270',            # Italian GP
    'red_bull_ring': '1271',    # Austrian GP
    'catalunya': '1272',        # Spanish GP
    'villeneuve': '1273',       # Canadian GP
    'miami': '1274',            # Miami GP
    'imola': '1275',            # Emilia-Romagna GP
    'marina_bay': '1276',       # Singapore GP
    'suzuka': '1277',           # Japanese GP
    'losail': '1278',           # Qatar GP
    'cota': '1279',             # United States GP
    'rodriguez': '1280',        # Mexican GP
    'interlagos': '1281',       # Brazilian GP
    'vegas': '1282',            # Las Vegas GP
    'yas_marina': '1283',       # Abu Dhabi GP
    'jeddah': '1284',           # Saudi Arabian GP
    'albert_park': '1285',      # Australian GP
    'shanghai': '1286',         # Chinese GP
    'baku': '1287',             # Azerbaijan GP
    'zandvoort': '1288',        # Dutch GP
}

DRIVER_NAME_MAPPING = {
    'LandoNorrisNOR': 'Lando Norris',
    'OscarPiastriPIA': 'Oscar Piastri',
    'CharlesLeclercLEC': 'Charles Leclerc',
    'IsackHadjarHAD': 'Isack Hadjar',
    'LewisHamiltonHAM': 'Lewis Hamilton',
    'OliverBearmanBEA': 'Oliver Bearman',
    'KimiAntonelliANT': 'Andrea Kimi Antonelli',
    'GeorgeRussellRUS': 'George Russell',
    'MaxVerstappenVER': 'Max Verstappen',
    'LanceStrollSTR': 'Lance Stroll',
    'AlexanderAlbonALB': 'Alexander Albon',
    'EstebanOconOCO': 'Esteban Ocon',
    'PierreGaslyGAS': 'Pierre Gasly',
    'LiamLawsonLAW': 'Liam Lawson',
    'CarlosSainzSAI': 'Carlos Sainz',
    'YukiTsunodaTSU': 'Yuki Tsunoda',
    'FrancoColapintoCOL': 'Franco Colapinto',
    'GabrielBortoletoBOR': 'Gabriel Bortoleto',
    'FernandoAlonsoALO': 'Fernando Alonso',
    'NicoHulkenbergHUL': 'Nico Hülkenberg',
}

DEFAULT_SCRAPE_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.5',
    'Accept-Encoding': 'gzip, deflate',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
}

_PRACTICE_SESSIONS = ('FP1', 'FP2', 'FP3')
_PRACTICE_SOURCE_FOOTER = (
    '! colspan="14" style="text-align:center" |\'\'\'Source:\'\'\' '
    '<ref name="P1">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_1_classification.pdf '
    '{{PAGENAME}} - FP1 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>'
    '<ref name="P2">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_2_classification.pdf '
    '{{PAGENAME}} - FP2 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>'
    '<ref name="P3">[https://www.fia.com/system/files/decision-document/{{lc: {{PAGENAMEE}}}}_-_free_practice_3_classification.pdf '
    '{{PAGENAME}} - FP3 Classification] (PDF). Fédération Internationale de l\'Automobile.</ref>'
)


def _parse_base_seconds(base_time):
    if ':' not in base_time:
        return float(base_time)
    parts = base_time.split(':')
    return int(parts[0]) * 60 + float(parts[1])


def convert_time_differential_to_absolute(base_time, differential):
    """Convert a time differential (e.g., +0.087s) to an absolute time based on a base time."""
    try:
        diff_seconds = float(differential.replace('+', '').replace('s', ''))
        total_seconds = _parse_base_seconds(base_time) + diff_seconds
        minutes = int(total_seconds // 60)
        seconds = total_seconds % 60
        return f"{minutes}:{seconds:06.3f}" if minutes > 0 else f"{seconds:.3f}"
    except (ValueError, IndexError):
        return differential


def validate_f1_url(url):
    """Validate if a URL appears to be a valid F1.com practice session URL."""
    if not url or not isinstance(url, str):
        return False
    parsed = urlparse(url)
    checks = (
        parsed.scheme == 'https',
        parsed.hostname == 'www.formula1.com',
        '/en/results/' in parsed.path,
        '/practice/' in parsed.path,
        parsed.path.rstrip('/').split('/')[-1].isdigit(),
    )
    return all(checks)


def _extract_circuit_id(race_info, race_name):
    if 'circuitId' in race_info:
        return race_info['circuitId']
    if 'circuit' in race_info:
        return race_info['circuit']
    if 'circuitName' in race_info:
        return race_info['circuitName'].lower().replace(' ', '_')
    return race_name.replace('-', '_')


def _resolve_race_id(year, race, circuit_id):
    if year == 2026:
        race_id = str(1278 + race) if race <= 3 else str(1280 + race)
        print(f"Using dynamic 2026 race ID: {race_id} for round {race}")
        return race_id
    race_id = RACE_ID_MAPPING.get(circuit_id, '1266')
    print(f"Using race ID: {race_id} for circuit: {circuit_id}")
    return race_id


def _build_session_urls(year, race_id, race_name):
    base = f"https://www.formula1.com/en/results/{year}/races/{race_id}/{race_name}/practice"
    return {session: f"{base}/{idx}" for idx, session in enumerate(_PRACTICE_SESSIONS, start=1)}


def _resolve_scraping_target(year, race, custom_race_id=None, custom_race_name=None):
    if custom_race_id and custom_race_name:
        print(f"Using custom race ID: {custom_race_id} and race name: {custom_race_name}")
        return custom_race_id, custom_race_name
    try:
        schedule = f1.get_schedule(year)
    except Exception as e:
        print(f"Error getting race schedule: {str(e)}")
        return None, None
    if race > len(schedule):
        print(f"Race {race} not found in {year} season")
        return None, None
    race_info = schedule.iloc[race - 1]
    race_name = race_info['raceName'].lower().replace(' ', '-')
    print(f"Schedule columns: {schedule.columns.tolist()}")
    print(f"Race info: {race_info.to_dict()}")
    circuit_id = _extract_circuit_id(race_info, race_name)
    print(f"Found race: {race_info['raceName']} at {circuit_id}")
    return _resolve_race_id(year, race, circuit_id), race_name


def _normalize_scraped_time(time_value):
    if time_value.startswith('+'):
        return time_value[1:] + 's'
    if time_value and not time_value.startswith('1:'):
        return time_value + 's'
    return time_value


def _clean_scraped_driver_name(raw_name):
    if ' ' not in raw_name:
        return raw_name
    parts = raw_name.split()
    return parts[0] + ' ' + parts[1]


def _parse_practice_row(row):
    cells = row.find_all(['td', 'th'])
    if len(cells) < 4:
        return None
    try:
        driver_name = _clean_scraped_driver_name(cells[2].get_text(strip=True))
        entry = {
            'position': cells[0].get_text(strip=True),
            'time': _normalize_scraped_time(cells[4].get_text(strip=True)),
            'number': cells[1].get_text(strip=True),
            'team': cells[3].get_text(strip=True),
        }
        return driver_name, entry
    except (IndexError, AttributeError) as e:
        print(f"Error parsing row: {str(e)}")
        return None


def _is_practice_results_table(table):
    table_text = table.get_text().lower()
    return 'pos' in table_text and ('time' in table_text or 'gap' in table_text)


def _parse_practice_table(table):
    parsed = {}
    for row in table.find_all('tr'):
        result = _parse_practice_row(row)
        if not result:
            continue
        driver_name, entry = result
        parsed[driver_name] = entry
        print(f"Found {driver_name}: P{entry['position']}, {entry['time']}")
    return parsed


def _extract_practice_table_data(html_bytes, session):
    soup = BeautifulSoup(html_bytes, 'html.parser')
    for table in soup.find_all('table'):
        if _is_practice_results_table(table):
            print(f"Found potential practice results table for {session}")
            return _parse_practice_table(table)
    print(f"No practice results table found for {session}")
    return {}


def _scrape_single_session(session, url):
    print(f"Attempting to scrape {session} data from: {url}")
    response = requests.get(url, headers=DEFAULT_SCRAPE_HEADERS, timeout=15)
    if response.status_code != 200:
        print(f"Failed to fetch {session} data: HTTP {response.status_code}")
        return {}
    return _extract_practice_table_data(response.content, session)


def scrape_f1_practice_data(year, race, custom_race_id=None, custom_race_name=None):
    """Scrape practice session data from F1.com using Ergast API for correct race information."""
    print(f"Attempting to scrape practice data for {year} race {race} from F1.com...")
    race_id, race_name = _resolve_scraping_target(year, race, custom_race_id, custom_race_name)
    if not race_id:
        return {}
    practice_data = {session: {} for session in _PRACTICE_SESSIONS}
    for session, url in _build_session_urls(year, race_id, race_name).items():
        try:
            practice_data[session] = _scrape_single_session(session, url)
            time.sleep(2)
        except Exception as e:
            print(f"Error scraping {session}: {str(e)}")
    return practice_data


def create_practice_scraping_report(year, race):
    """Create a comprehensive report about F1.com scraping attempts."""
    return f"""
=== F1.com Practice Data Scraping Report ===

Attempted to scrape practice data for {year} race {race}

FINDINGS:
1. F1.com appears to have changed their URL structure
2. Practice session data may not be publicly accessible
3. Anti-scraping measures may be in place
4. Data may be loaded dynamically via JavaScript

RECOMMENDATIONS:
1. Manual data entry: Manually fill in practice times and positions
2. Alternative sources: Use other F1 data sources (Wikipedia, motorsport.com, etc.)
3. API investigation: Research if F1.com has public APIs
4. Browser automation: Use Selenium or similar tools for dynamic content
5. Data partnerships: Consider official F1 data partnerships

ALTERNATIVE APPROACHES:
1. Wikipedia scraping: Practice data is often available on Wikipedia
2. Motorsport.com: May have practice session data
3. F1 official app: May provide data through mobile APIs
4. Social media: Teams often post practice times on social media
5. Live timing: Use live timing data during practice sessions

TECHNICAL NOTES:
- F1.com uses modern web technologies (React, Angular, etc.)
- Content may be loaded dynamically after page load
- Anti-bot measures may be in place
- URL structure varies by season and race

"""


def get_practice_data_from_f1_com(year, race):
    """Alternative approach placeholder for extracting practice data from F1.com."""
    print(f"Attempting to get practice data for {year} race {race} from F1.com...")
    print("Note: F1.com may require different approaches for data extraction")
    print("This function is a starting point and may need customization based on F1.com's current structure")
    return None


def _prompt_custom_fp1_url():
    print("Please provide the correct URL for FP1:")
    print("Format: https://www.formula1.com/en/results/[year]/races/[race_id]/[race_name]/practice/1")
    print("Note: FP2 and FP3 URLs will be automatically generated from the FP1 URL.")
    custom_url = input("Enter FP1 URL: ").strip()
    if not custom_url:
        print("No URL provided. Using default URLs...")
        return None
    if not validate_f1_url(custom_url) or '/practice/1' not in custom_url:
        print("Invalid F1.com URL format. Please provide a valid F1.com practice session URL.")
        print("Example: https://www.formula1.com/en/results/2025/races/1267/netherlands/practice/1")
        return False
    _log_custom_url_preview(custom_url)
    return custom_url


def _log_custom_url_preview(custom_url):
    print(f"Using custom FP1 URL: {custom_url}")
    url_parts = custom_url.split('/')
    print(f"URL parts: {url_parts}")
    if len(url_parts) >= 9:
        print(f"Race ID will be: {url_parts[7]}")
        print(f"Race name will be: {url_parts[8]}")
    print(f"Generated FP2 URL: {custom_url.replace('/practice/1', '/practice/2')}")
    print(f"Generated FP3 URL: {custom_url.replace('/practice/1', '/practice/3')}")


def _read_url_confirmation_step():
    user_input = input("\nAre these URLs correct? (y/n): ").lower().strip()
    if user_input in ('y', 'yes'):
        print("Proceeding with the proposed URLs...")
        return True, None
    if user_input in ('n', 'no'):
        result = _prompt_custom_fp1_url()
        return (result is not False), result
    print("Please enter 'y' for yes or 'n' for no.")
    return False, None


def _confirm_practice_urls():
    while True:
        done, custom_url = _read_url_confirmation_step()
        if done:
            return custom_url


def _apply_custom_url_overrides(custom_url, race_id, race_name):
    if not custom_url:
        return race_id, race_name
    url_parts = custom_url.split('/')
    if len(url_parts) >= 9:
        print(f"Updated race ID: {url_parts[7]}, race name: {url_parts[8]}")
        return url_parts[7], url_parts[8]
    print(f"URL has {len(url_parts)} parts, expected at least 9. URL structure may be different.")
    return race_id, race_name


def _find_p1_time(session_dict):
    for data in session_dict.values():
        try:
            if int(data.get('position', '999')) == 1:
                return data.get('time', '')
        except (ValueError, TypeError):
            continue
    return None


def _is_absolute_time(time_str):
    return bool(time_str) and ':' in time_str and not time_str.startswith('+')


def _find_fastest_session_time(session_dict):
    if not session_dict:
        return None
    p1_time = _find_p1_time(session_dict)
    if p1_time:
        return p1_time
    candidates = [d.get('time', '') for d in session_dict.values() if _is_absolute_time(d.get('time', ''))]
    return min(candidates) if candidates else None


def _find_driver_session_data(session_dict, driver_name):
    if driver_name in session_dict:
        return session_dict[driver_name]
    compact = driver_name.replace(' ', '')
    if compact in session_dict:
        return session_dict[compact]
    for scraped_name, api_name in DRIVER_NAME_MAPPING.items():
        if api_name == driver_name and scraped_name in session_dict:
            return session_dict[scraped_name]
    return None


def _needs_diff_conversion(time_str, fastest_time):
    if time_str == 'No Time' or not fastest_time:
        return False
    return time_str.startswith('+') or (time_str.endswith('s') and ':' not in time_str)


def _print_session_cells(session_dict, fastest_time, driver_name):
    entry = _find_driver_session_data(session_dict or {}, driver_name)
    if not entry:
        print('| colspan="2" align=center | {{abbr|DNP|Did Not Participate}}')
        return
    lap_time = entry.get('time', 'No Time')
    if _needs_diff_conversion(lap_time, fastest_time):
        lap_time = convert_time_differential_to_absolute(fastest_time, lap_time)
    print("| " + lap_time)
    print("| align=center | " + entry.get('position', 'N/A'))


def _resolve_driver_team(driver_id, quali_results, constructors):
    if quali_results is None:
        return "{{Team-Placeholder}}"
    driver_quali = quali_results[quali_results['driverID'] == driver_id]
    if len(driver_quali) == 0:
        return "{{Team-Placeholder}}"
    constructor_id = driver_quali.iloc[0]['constructorID']
    return constructors.get(constructor_id, '{{' + constructor_id + '-CON}}')


def _print_practice_header():
    print("===Practice Results===")
    print("The full practice results for the '''{{PAGENAME}}''' are outlined below:\n")
    print('{| class="hidden wikitable sortable" style="width:100%"')
    print('! rowspan="2" |<span style="cursor:help;" title="Car number">No.</span>!! rowspan="2" class="unsortable" |Driver!! rowspan="2" class="unsortable" |Team!! colspan="2" class="unsortable" |FP1 !! colspan="2" class="unsortable" |FP2 !! colspan="2" class="unsortable" |FP3')
    print("|-")
    print("!Time!!Pos!!Time!!Pos!!Time!!Pos")


def _load_practice_inputs(year, race):
    try:
        drivers = f1.get_drivers(year, race)
        drivers['permanentNumber'] = pd.to_numeric(drivers['permanentNumber'], errors='coerce')
        drivers = drivers.sort_values(by=['permanentNumber'])
    except Exception:
        print("Could not fetch driver data. Please check year and race parameters.")
        return None, None
    try:
        quali_results = f1.get_qualifying_result(year, race)
    except Exception:
        quali_results = None
    return drivers, quali_results


def _prepare_practice_urls(year, race):
    try:
        schedule = f1.get_schedule(year)
    except Exception as e:
        print(f"Error getting race schedule: {str(e)}")
        return None, None
    if race > len(schedule):
        print(f"Race {race} not found in {year} season")
        return None, None
    race_info = schedule.iloc[race - 1]
    race_name = race_info['raceName'].lower().replace(' ', '-')
    circuit_id = _extract_circuit_id(race_info, race_name)
    race_id = RACE_ID_MAPPING.get(circuit_id, '1266')
    target = {
        'display_name': race_info['raceName'],
        'year': year,
        'circuit_id': circuit_id,
        'race_id': race_id,
        'race_name': race_name,
    }
    _print_proposed_urls(target)
    custom_url = _confirm_practice_urls()
    return _apply_custom_url_overrides(custom_url, race_id, race_name)


def _print_proposed_urls(target):
    print(f"\nProposed scraping URLs for {target['display_name']} ({target['year']}):")
    print(f"Race: {target['display_name']} ({target['year']})")
    print(f"Circuit ID: {target['circuit_id']}")
    print(f"Race ID: {target['race_id']}")
    print(f"Race Name: {target['race_name']}")
    print("\nPractice Session URLs:")
    for session, url in _build_session_urls(target['year'], target['race_id'], target['race_name']).items():
        print(f"  {session}: {url}")


def _print_missing_practice_note(year, race):
    print("\n'''Note:''' Practice session data could not be scraped from F1.com.")
    print("This may be due to:")
    print("1. F1.com's current website structure")
    print("2. Data not being publicly available")
    print("3. Anti-scraping measures")
    print("4. Network connectivity issues")
    print("\nTo populate this table with actual practice times, you would need to:")
    print("1. Manually fill in the times and positions")
    print("2. Use alternative data sources")
    print("3. Modify the scraping function based on F1.com's current structure")
    print("\n" + "=" * 50)
    print(create_practice_scraping_report(year, race))
    print("=" * 50)


def _print_driver_practice_row(driver, ctx):
    driver_number = int(driver['permanentNumber']) if pd.notna(driver['permanentNumber']) else 0
    driver_name = driver['givenName'] + ' ' + driver['familyName']
    print("|-")
    print("! " + str(driver_number))
    print("| " + ctx['get_flag'](driver['nationality']) + " [[" + driver_name + "]]")
    print("| " + _resolve_driver_team(driver['driverId'], ctx['quali_results'], ctx['constructors']))
    practice_data = ctx['practice_data']
    if not ctx['has_any_practice']:
        for _ in _PRACTICE_SESSIONS:
            print('| colspan="2" align=center | {{abbr|DNP|Did Not Participate}}')
        return
    for session in _PRACTICE_SESSIONS:
        _print_session_cells(practice_data.get(session), ctx['fastest_times'].get(session), driver_name)


def _log_final_scrape_plan(year, race_id, race_name):
    print("Attempting to scrape practice data from F1.com...")
    print(f"\nFinal values for scraping:\n  Year: {year}\n  Race ID: {race_id}\n  Race Name: {race_name}")
    print("\nFinal URLs to be scraped:")
    for session, url in _build_session_urls(year, race_id, race_name).items():
        print(f"  {session}: {url}")


def _render_practice_rows(drivers, ctx):
    for _, driver in drivers.iterrows():
        _print_driver_practice_row(driver, ctx)
    print("|-")
    print(_PRACTICE_SOURCE_FOOTER)
    print("|}")


def _print_practice_summary(year, race, has_any_practice):
    if not has_any_practice:
        _print_missing_practice_note(year, race)
    print("\n✅ **Practice Results Table Generated**")
    print(f"Successfully created practice results table for {year} race {race}")
    print("You can now copy the table above and paste it into your F1 Wiki article.")


def _build_practice_render_context(quali_results, practice_data, get_flag, constructors):
    has_any = bool(practice_data) and any(practice_data.get(s) for s in _PRACTICE_SESSIONS)
    return {
        'quali_results': quali_results,
        'practice_data': practice_data,
        'has_any_practice': has_any,
        'fastest_times': {s: _find_fastest_session_time((practice_data or {}).get(s)) for s in _PRACTICE_SESSIONS},
        'get_flag': get_flag,
        'constructors': constructors,
    }


def practice(year=None, race=None, get_flag=None, constructors=None):
    """Generate practice results table for F1 Wiki."""
    if year is None or race is None:
        print("Practice function requires both year and race parameters.")
        print("Usage: python f1.py practice <year> <race>")
        print("Example: python f1.py practice 2024 5")
        return False

    _print_practice_header()
    drivers, quali_results = _load_practice_inputs(year, race)
    if drivers is None:
        return False

    race_id, race_name = _prepare_practice_urls(year, race)
    if not race_id:
        return False

    _log_final_scrape_plan(year, race_id, race_name)
    practice_data = scrape_f1_practice_data(year, race, custom_race_id=race_id, custom_race_name=race_name)
    ctx = _build_practice_render_context(quali_results, practice_data, get_flag, constructors)
    _render_practice_rows(drivers, ctx)
    _print_practice_summary(year, race, ctx['has_any_practice'])
    return None
