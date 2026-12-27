#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import sys
import pyergast as f1
import pandas as pd
from f1_practice import (
    convert_time_differential_to_absolute,
    create_practice_scraping_report,
    get_practice_data_from_f1_com,
    practice as _run_practice,
    scrape_f1_practice_data,
    validate_f1_url,
)

# Constants
flags = {
    "British": "{{GBR}}",
    "Dutch": "{{NED}}",
    "Finnish": "{{FIN}}",
    "French": "{{FRA}}",
    "Spanish": "{{ESP}}",
    "Japanese": "{{JPN}}",
    "German": "{{GER}}",
    "Mexican": "{{MEX}}",
    "Canadian": "{{CAN}}",
    "Monegasque": "{{MCO}}",
    "Australian": "{{AUS}}",
    "Italian": "{{ITA}}",
    "Russian": "{{RAF}}",
    "Chinese": "{{CHN}}",
    "Thai": "{{THA}}",
    "Brazilian": "{{BRA}}",
    "Belgian": "{{BEL}}",
    "Danish": "{{DEN}}",
    "Indonesian": "{{INA}}",
    "Swedish": "{{SWE}}",
    "Polish": "{{POL}}",
    "American": "{{USA}}",
    "New Zealander": "{{NZL}}",
    "Argentine": "{{ARG}}",
}

constructors = {
    "mercedes": "{{GER}} {{Mercedes-CON}}",
    "red_bull": "{{AUT}} {{Red Bull-CON}}",
    "aston_martin": "{{GBR}} {{Aston Martin-Honda}}",
    "ferrari": "{{ITA}} {{Ferrari-CON}}",
    "haas": "{{USA}} {{Haas-Ferrari}}",
    "williams": "{{GBR}} {{Williams-Mercedes}}",
    "alphatauri": "{{ITA}} {{AlphaTauri-Red Bull}}",
    "alpine": "{{FRA}} {{Alpine-Mercedes}}",
    "mclaren": "{{GBR}} {{McLaren-Mercedes}}",
    "alfa": "{{SUI}} {{Alfa Romeo-Ferrari}}",
    "racing_point": "{{GBR}} {{Racing Point-BWT Mercedes}}",
    "renault": "{{FRA}} {{Renault-CON}}",
    "sauber": "{{SUI}} {{Sauber-Ferrari}}",
    "rb": "{{ITA}} {{Racing Bulls-CON}}",
    "cadillac": "{{USA}} {{Cadillac-Ferrari}}",
    "audi": "{{SUI}} {{Audi-CON}}",
}

statuses = {
    "R": "{{abbr|Ret|Retired}}",
    "D": "{{abbr|DSQ|Disqualified}}",
    "W": "{{abbr|DNS|Did not start}}",
}

_FASTEST_LAP_POINTS = {'26', '19', '16', '13', '11', '9', '7', '5', '3'}
_ORDINAL_TEMPLATES = {'1': '{{1st}}', '2': '{{2nd}}', '3': '{{3rd}}'}
_ORDINAL_SUFFIXES = {'21': 'st', '22': 'nd', '23': 'rd'}


# Helpers
def find_107_time(time_str):
    minute = 0
    seconds = 0.00
    try:
        parts = time_str.split(":")
        minute = int(parts[0])
        seconds = float(parts[1])
    except Exception:
        pass

    return_time = seconds + (60.00 if minute > 0 else 0.00)
    return_time *= 1.07
    rt_minutes = int(return_time // 60.00)
    return_time %= 60.00
    return f"{rt_minutes}:{round(return_time, 3)}"


def getFlag(flag):
    return flags.get(flag, "{{NoFlag}}")


def get_previous_race(year, race):
    """Get the previous race number for comparison, or None for round 1."""
    if race is None or race <= 1:
        return None
    return race - 1


def _lookup_entity_position(standings_df, entity_id, is_driver):
    column = 'driverID' if is_driver else 'constructorID'
    row = standings_df[standings_df[column] == entity_id]
    return int(row.iloc[0]['position']) if len(row) > 0 else None


def _format_position_delta(current_pos, previous_pos):
    if current_pos == previous_pos:
        return "{{X}}"
    if current_pos < previous_pos:
        return "{{+}}" + str(previous_pos - current_pos)
    return "{{-}}" + str(current_pos - previous_pos)


def calculate_position_change(current_standings, previous_standings, entity_id, is_driver=True):
    """Calculate position change for a driver or constructor."""
    if previous_standings is None:
        return "{{X}}"
    current_pos = _lookup_entity_position(current_standings, entity_id, is_driver)
    previous_pos = _lookup_entity_position(previous_standings, entity_id, is_driver)
    if current_pos is None or previous_pos is None:
        return "{{X}}"
    return _format_position_delta(current_pos, previous_pos)


# Grid
def grid(year=None, race=None):
    try:
        qualifying_results = f1.get_qualifying_result(year, race)
    except Exception:
        print("No data available.")
        return False

    print("===Grid===")
    print('<div class="mw-customtoggle-Grid wds-button wds-is-secondary">Show Grid</div>')
    print('<div class="mw-collapsible mw-collapsed" id="mw-customcollapsible-Grid">')
    print("{{Grid/2-2/34r")
    for row in range(len(qualifying_results)):
        col = qualifying_results.iloc[row, :]
        name = col.iloc[3]
        last_name = name.split(" ").pop()
        print(f"| {getFlag(col.iloc[4])} {col.iloc[0]}. [[{name}|{last_name}]]")
    print("}}</div>")
    return None


# Qualifying
def _is_present_time(val):
    return pd.notna(val) and str(val) not in ("nan", "")


def _find_fastest_quali_number(sorted_df, time_col_index):
    for idx in range(len(sorted_df)):
        row = sorted_df.iloc[idx, :]
        if _is_present_time(row.iloc[time_col_index]):
            return row.iloc[0]
    return None


def _find_rank_in_sorted(sorted_df, number):
    for idx in range(len(sorted_df)):
        if sorted_df.iloc[idx, :].iloc[0] == number:
            return str(1 + idx)
    return None


def _format_quali_time_cell(raw_time, is_fastest):
    if not _is_present_time(raw_time):
        return "| "
    text = str(raw_time)
    return f"| '''{text}'''" if is_fastest else f"| {text}"


def _print_qualifying_header(total_drivers):
    header = """===Qualifying Results===
The full qualifying results for the '''{{PAGENAME}}''' are outlined below:

{|class="wikitable" width=100% style="font-size:77%"
! rowspan=2 width=4% | <span style="cursor:help" title="Position">Pos.</span>
! rowspan=2 width=5% | <span style="cursor:help" title="Car Number">No.</span>
! rowspan=2 width=23% | Driver
! rowspan=2 width=23% | Team
| rowspan=26 width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="Qualifying 1">Q1</span>
| rowspan=26 width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="Qualifying 2">Q2</span>
| rowspan=26 width=1px |
! colspan=2 width=13% | <span style="cursor:help" title="Qualifying 3">Q3</span>
! rowspan=2 width=5% | Grid
|-
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time
! width=4% | <span style="cursor:help" title="Position">Pos.</span>
! width=9% | Time""".replace("rowspan=26", f"rowspan={total_drivers + 6}")
    print(header)


def _print_q2_active_row(row, col, ctx):
    rank = col.iloc[1] if row >= ctx['q3_count'] else _find_rank_in_sorted(ctx['sort_Q2'], col.iloc[0])
    if rank is not None:
        print("! " + rank)
    print(_format_quali_time_cell(col.iloc[8], ctx['fastest_Q2'] == col.iloc[0]))


def _print_q2_section(row, col, ctx):
    q2_cutoff = ctx['q3_count'] + ctx['q2_elim_count']
    if row < q2_cutoff:
        _print_q2_active_row(row, col, ctx)
        return
    if row == q2_cutoff:
        span = ctx['q1_elim_count']
        for prefix in ('!', '|', '!', '|'):
            print(f'{prefix} rowspan="{span}" |')


def _print_q3_section(row, col, ctx):
    if row < ctx['q3_count']:
        print("! " + col.iloc[1])
        print(_format_quali_time_cell(col.iloc[9], row == 0))
        return
    if row == ctx['q3_count']:
        span = ctx['q2_elim_count']
        print(f'! rowspan="{span}" |')
        print(f'| rowspan="{span}" |')


def _print_qualifying_row(row, col, ctx):
    team = constructors.get(col.iloc[5], '{{' + col.iloc[5] + '-CON}}')
    number, pos = col.iloc[0], col.iloc[1]
    q2_cutoff = ctx['q3_count'] + ctx['q2_elim_count']
    separator = '|-\n|colspan=14 style="border-bottom:hidden"|\n|-\n|colspan=14|\n|-'
    print(separator if row in (ctx['q3_count'], q2_cutoff) else "|-")
    print("! " + pos)
    print("| align=center | " + number)
    print("| " + getFlag(col.iloc[4]) + ' [[' + col.iloc[3] + ']]')
    print("| " + team)
    q1_rank = pos if row >= q2_cutoff else _find_rank_in_sorted(ctx['sort_Q1'], number)
    if q1_rank is not None:
        print("! " + q1_rank)
    print(_format_quali_time_cell(col.iloc[7], ctx['fastest_Q1'] == number))
    _print_q2_section(row, col, ctx)
    _print_q3_section(row, col, ctx)
    print("! " + pos)


def qualifying(year=None, race=None):
    try:
        q = f1.get_qualifying_result(year, race)
    except Exception:
        print("No data available.")
        return False

    total_drivers = len(q)
    q3_count = min(10, total_drivers)
    q2_elim_count = max(0, (total_drivers - q3_count) // 2)
    sort_q1 = q.sort_values(by=['Q1'])
    sort_q2 = q[q['Q2'].notna() & (q['Q2'] != '') & (q['Q2'] != 'nan')].sort_values(by=['Q2'])
    fastest_q1 = _find_fastest_quali_number(sort_q1, 7)
    fastest_row = q[q.iloc[:, 0] == fastest_q1]
    one_zero_seven = str(fastest_row.iloc[0, 7]) if len(fastest_row) > 0 else None

    ctx = {
        'q3_count': q3_count,
        'q2_elim_count': q2_elim_count,
        'q1_elim_count': max(0, total_drivers - q3_count - q2_elim_count),
        'sort_Q1': sort_q1,
        'sort_Q2': sort_q2,
        'fastest_Q1': fastest_q1,
        'fastest_Q2': _find_fastest_quali_number(sort_q2, 8),
    }
    _print_qualifying_header(total_drivers)
    for row in range(total_drivers):
        _print_qualifying_row(row, q.iloc[row, :], ctx)
    print("|-")
    print("! colspan=14 | [[107% Time]]: " + find_107_time(one_zero_seven))
    print("|-")
    print("! colspan=14 | Source:<ref name=QR>[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_final_qualifying_classification.pdf {{PAGENAME}} - Final Qualifying Classification] (PDF). Fédération Internationale de l'Automobile.</ref>")
    print("|}")
    print("*'''Bold''' indicates the fastest driver's time in each session.")
    return None


# Race
def _print_race_header(sprint):
    heading = "===Sprint Results===" if sprint else "===Results==="
    label = "Sprint" if sprint else "race"
    print(f"""{heading}\nThe full {label} results for the '''{{{{PAGENAME}}}}''' are outlined below:\n{{| class="wikitable"\n! <span style="cursor:help;" title=" Position">Pos.</span>\n! <span style="cursor:help;" title=" Car number">No.</span>\n! Driver\n! Constructor\n! <span style="cursor:help;" title=" Laps completed">Laps</span>\n! <span style="cursor:help;" title=" Time for winner, time or number laps behind leader or reason for retirement">Time/Retired</span>\n! <span style="cursor:help;" title=" Grid position">Grid</span>\n! <span style="cursor:help;" title=" Points gained from race">Points</span>""")


def _print_race_points(points, pos, sprint):
    if points == '0':
        return
    has_fl_bonus = sprint is None and (points in _FASTEST_LAP_POINTS or (points == '2' and pos == '10'))
    suffix = "<sup>{{abbr|[[Fastest Lap|FL]]|+1 point for achieving the fastest lap}}</sup>" if has_fl_bonus else ""
    print(f"! {points}{suffix}")


def _print_race_row(x, y, total_rows, sprint):
    team = constructors.get(y[8], '{{' + y[9] + '-CON}}')
    flag_prefix = flags[y[7]] + ' ' if y[7] in flags else ''
    driver = f"{flag_prefix}[[{y[6]}]]"
    grid_text = y[3] if y[3] != "0" else "{{abbr|PL|Pit Lane}}"
    pos = y[2]
    print("|-")
    print("! " + statuses.get(pos, pos))
    print("| align=center | " + y[0])
    print("| " + driver)
    print("| " + team)
    print("| " + y[10])
    print("| " + (y[11] if pd.isna(y[12]) else y[12]['time']))
    print("| " + grid_text)
    _print_race_points(y[4], pos, sprint)
    blank_start = 8 if sprint else 10
    if x == blank_start:
        print(f"! rowspan={total_rows - blank_start} |")


def _print_race_footer(sprint):
    print('|-')
    if sprint:
        print('''! colspan="8" | Source:<ref name="SR">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_final_sprint_classification.pdf {{PAGENAME}} - Final Sprint Classification] (PDF). Fédération Internationale de l'Automobile.</ref>''')
    else:
        print('''! colspan="8" | Source:<ref name="RR">[https://www.fia.com/system/files/decision-document/{{lc:{{PAGENAMEE}}}}_-_final_race_classification.pdf {{PAGENAME}} - Final Race Classification] (PDF). Fédération Internationale de l'Automobile.</ref>''')
    print('|}')


def race(year=None, race=None, sprint=None):
    try:
        data = f1.get_sprint_result(year, race) if sprint else f1.get_race_result(year, race)
    except Exception:
        print("No data available.")
        return False

    _print_race_header(sprint)
    for x in range(len(data)):
        _print_race_row(x, data.iloc[x, :], len(data), sprint)
    _print_race_footer(sprint)
    return None


# Standings
def _format_standing_pos(pos, allow_20s=True):
    if pos in _ORDINAL_TEMPLATES:
        return _ORDINAL_TEMPLATES[pos]
    suffix = _ORDINAL_SUFFIXES.get(pos, 'th') if allow_20s else 'th'
    return f"{pos}{suffix}"


def _print_standing_row(entry):
    pos = entry['pos']
    label = entry['label']
    pts = entry['pts']
    print("|-")
    print("| " + _format_standing_pos(pos, entry.get('allow_20s', True)))
    print("| " + (f"'''{label}'''" if pos == '1' else label))
    print("| " + (f"'''{pts}'''" if pos == '1' else pts))
    print("| " + entry['pos_change'])


def _print_driver_standings_table(ds, previous_ds):
    print('{|class="wikitable" style="width:88%"')
    print("! colspan=4|Drivers' World Championship\n|-\n! <span style=\"cursor:help\" title=\"Position\">Pos.</span>\n! Driver\n! <span style=\"cursor:help\" title=\"Points\">Pts.</span>\n! +/-")
    last_name = ''
    for x in range(len(ds)):
        y = ds.iloc[x, :]
        last_name = y[5]
        flag_prefix = flags[y[6]] + ' ' if y[6] in flags else ''
        _print_standing_row({
            'pos': y[1],
            'label': f"{flag_prefix}[[{last_name}]]",
            'pts': y[2],
            'pos_change': calculate_position_change(ds, previous_ds, y[4], is_driver=True),
            'allow_20s': True,
        })
    print("|}")
    return last_name


def _print_constructor_standings_table(cs, previous_cs, fallback_name):
    print('{|class="wikitable" style="width:85%"')
    print("! colspan=4|Constructors' World Championship\n|-\n! <span style=\"cursor:help\" title=\"Position\">Pos.</span>\n! Team\n! <span style=\"cursor:help\" title=\"Points\">Pts.</span>\n! +/-")
    for x in range(len(cs)):
        z = cs.iloc[x, :]
        _print_standing_row({
            'pos': z[1],
            'label': constructors.get(z[4], '{{' + fallback_name + '-CON}}'),
            'pts': z[2],
            'pos_change': calculate_position_change(cs, previous_cs, z[4], is_driver=False),
            'allow_20s': False,
        })
    print("|}")


def _fetch_previous_standings(year, race):
    previous_race = get_previous_race(year, race)
    if previous_race is None:
        return None, None
    try:
        return f1.driver_standings(year, previous_race), f1.constructor_standings(year, previous_race)
    except Exception:
        return None, None


def standings(year=None, race=None):
    try:
        ds = f1.driver_standings(year, race)
        cs = f1.constructor_standings(year, race)
    except Exception:
        print("No data available.")
        return False

    previous_ds, previous_cs = _fetch_previous_standings(year, race)
    print("==Standings==\n")
    print("{{Col-begin}}\n{{Col-2}}")
    last_driver_name = _print_driver_standings_table(ds, previous_ds)
    print("{{Col-2}}")
    _print_constructor_standings_table(cs, previous_cs, last_driver_name)
    print("{{Col-end}}")
    return None


def practice(year=None, race=None):
    """Generate practice results table for F1 Wiki."""
    return _run_practice(year, race, get_flag=getFlag, constructors=constructors)


_CLI_NO_ARGS = {
    'race': lambda: race(),
    'grid': lambda: grid(),
    'quali': lambda: qualifying(),
    'standings': lambda: standings(),
    'sprint': lambda: race(sprint=True),
}

_CLI_WITH_ARGS = {
    'race': lambda y, r: race(y, r),
    'grid': lambda y, r: grid(y, r),
    'quali': lambda y, r: qualifying(y, r),
    'standings': lambda y, r: standings(y, r),
    'sprint': lambda y, r: race(y, r, True),
    'practice': lambda y, r: practice(y, r),
}


def _print_usage():
    print("\n")
    print(r"          ______                         _         __  __          ___ _    _ _______    _     _      ")
    print(r"         |  ____|                       | |       /_ | \ \        / (_) |  (_)__   __|  | |   | |     ")
    print(r"         | |__ ___  _ __ _ __ ___  _   _| | __ _   | |  \ \  /\  / / _| | ___   | | __ _| |__ | | ___ ")
    print(r"         |  __/ _ \| '__| '_ ` _ \| | | | |/ _` |  | |   \ \/  \/ / | | |/ / |  | |/ _` | '_ \| |/ _ \ ")
    print(r"         | | | (_) | |  | | | | | | |_| | | (_| |  | |    \  /\  /  | |   <| |  | | (_| | |_) | |  __/")
    print(r"         |_|  \___/|_|  |_| |_| |_|\__,_|_|\__,_|  |_|     \/  \/   |_|_|\_\_|  |_|\__,_|_.__/|_|\___|")
    print("\n\n This python script allows you to generate fully formatted WikiTables, specifically for Grand Prix articles at \n The Formula One Wiki on https://f1.fandom.com \n")
    print("Usage:\n\n")
    print("  Grabs data for latest grand prix and outputs a WikiTable that can then be pasted onto Fandom")
    print("      python3 f1.py race")
    print("      python3 f1.py sprint")
    print("      python3 f1.py standings")
    print("      python3 f1.py grid")
    print("      python3 f1.py quali\n\n")
    print("  If you specify a season number and race number,\n  you can retrive the data for any specific GP \n  all the way back to the first GP in 1950.")
    print("      python3 f1.py race 2020 15")
    print("      python3 f1.py sprint 2025 6")
    print("      python3 f1.py grid 2021 19")
    print("      python3 f1.py quali 2002 8")
    print("      python3 f1.py standings 2019 21")
    print("      python3 f1.py practice 2024 5")


def _dispatch_no_args(command):
    handler = _CLI_NO_ARGS.get(command.lower())
    if handler:
        handler()
        return
    print("You must enter an argument (race, quali, sprint, grid, standings)!")
    print("Note: practice requires year and race parameters: python f1.py practice <year> <race>")


def _dispatch_with_args(command, year_str, race_str):
    handler = _CLI_WITH_ARGS.get(command.lower())
    if handler:
        handler(int(year_str), int(race_str))
        return
    print("You must enter 3 arguments \n arg1: race, quali, grid, standings, practice \n arg2: Formula 1 season number (ex: 2021) \n arg3: Race number (ex. 1 -- first race of the season)")


def _main(argv):
    if len(argv) == 2:
        _dispatch_no_args(argv[1])
        return
    if len(argv) == 4:
        _dispatch_with_args(argv[1], argv[2], argv[3])
        return
    _print_usage()


if __name__ == '__main__':
    _main(sys.argv)
