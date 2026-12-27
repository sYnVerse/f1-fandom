/**
 * Verification tests for StatsF1 HTML classification parsing, driver mapping,
 * and Jolpica-vs-StatsF1 verification reporting.
 * Run: tsx scripts/verify-statsf1.ts
 */
import {
  findDriverId,
  getStatsF1Results,
  verifyResults,
  StatsF1DriverResult,
} from '../src/statsf1';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function expectReject(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn();
    throw new Error(`Expected rejection for ${label}`);
  } catch (e: any) {
    if (e?.message?.startsWith('Expected rejection')) throw e;
    console.log(`PASS reject: ${label}`);
  }
}

// --- findDriverId ---
assert(findDriverId('Max VERSTAPPEN') === 'max_verstappen', 'exact case-insensitive match');
assert(findDriverId('Andrea Kimi ANTONELLI') === 'antonelli', 'full name match for Antonelli');
assert(findDriverId('Kimi Antonelli') === 'antonelli', 'partial match for Kimi Antonelli');
assert(findDriverId('Carlos Sainz') === 'sainz', 'partial match for Carlos Sainz Jr.');
assert(findDriverId('Nico Hülkenberg') === 'hulkenberg', 'diacritic-insensitive match');
assert(findDriverId('Lando Norris') === 'norris', 'Lando Norris match');
assert(findDriverId('Completely Unknown Racer XYZ') === null, 'unknown driver returns null');
console.log('PASS: findDriverId');

// --- verifyResults ---
// 1. Both empty
{
  const r = verifyResults([], []);
  assert(r.success === true && r.mismatches.length === 0, 'both empty should succeed');
}

// 2. One empty
{
  const r = verifyResults(
    [{ driver: { driverId: 'max_verstappen' }, position: '1', points: '25' }],
    [],
  );
  assert(
    r.success === false && r.mismatches[0].includes('Result counts mismatch'),
    'empty StatsF1 mismatches',
  );
}

// 3. Full match including special status codes (R->ab, R->nc, D->dsq, W->np)
{
  const jolpi = [
    { driver: { driverId: 'max_verstappen' }, position: '1', positionText: '1', points: '25' },
    { driver: { driverId: 'norris' }, position: '2', positionText: '2', points: '18' },
    { driver: { driverId: 'leclerc' }, position: '18', positionText: 'R', points: '0' },
    { driver: { driverId: 'hamilton' }, position: '19', positionText: 'R', points: '0' },
    { driver: { driverId: 'russell' }, position: '20', positionText: 'D', points: '0' },
    { driver: { driverId: 'alonso' }, position: '21', positionText: 'W', points: '0' },
  ];
  const statsF1: StatsF1DriverResult[] = [
    {
      position: '1',
      driverNumber: '1',
      driverName: 'Max Verstappen',
      driverId: 'max_verstappen',
      team: 'Red Bull',
      laps: 58,
      points: 25,
      status: 'Finished',
    },
    {
      position: '2',
      driverNumber: '4',
      driverName: 'Lando Norris',
      driverId: 'norris',
      team: 'McLaren',
      laps: 58,
      points: 18,
      status: 'Finished',
    },
    {
      position: 'ab',
      driverNumber: '16',
      driverName: 'Charles Leclerc',
      driverId: 'leclerc',
      team: 'Ferrari',
      laps: 20,
      points: 0,
      status: 'Engine',
    },
    {
      position: 'nc',
      driverNumber: '44',
      driverName: 'Lewis Hamilton',
      driverId: 'hamilton',
      team: 'Ferrari',
      laps: 40,
      points: 0,
      status: 'Not Classified',
    },
    {
      position: 'dsq',
      driverNumber: '63',
      driverName: 'George Russell',
      driverId: 'russell',
      team: 'Mercedes',
      laps: 58,
      points: 0,
      status: 'Disqualified',
    },
    {
      position: 'np',
      driverNumber: '14',
      driverName: 'Fernando Alonso',
      driverId: 'alonso',
      team: 'Aston Martin',
      laps: 0,
      points: 0,
      status: 'Did Not Start',
    },
  ];
  const r = verifyResults(jolpi, statsF1);
  assert(r.success === true, `expected match, got mismatches: ${r.mismatches.join('; ')}`);
}

// 4. Position mismatch, points mismatch, missing driver each side
{
  const jolpi = [
    { driver: { driverId: 'max_verstappen' }, position: '1', positionText: '1', points: '25' },
    { driver: { driverId: 'norris' }, position: '2', positionText: '2', points: '18' },
    { driver: { driverId: 'piastri' }, position: '3', positionText: '3', points: '15' },
  ];
  const statsF1: StatsF1DriverResult[] = [
    {
      position: '2',
      driverNumber: '1',
      driverName: 'Max Verstappen',
      driverId: 'max_verstappen',
      team: 'Red Bull',
      laps: 58,
      points: 18,
      status: 'Finished',
    },
    {
      position: '2',
      driverNumber: '4',
      driverName: 'Lando Norris',
      driverId: 'norris',
      team: 'McLaren',
      laps: 58,
      points: 18,
      status: 'Finished',
    },
    {
      position: '4',
      driverNumber: '16',
      driverName: 'Charles Leclerc',
      driverId: 'leclerc',
      team: 'Ferrari',
      laps: 58,
      points: 12,
      status: 'Finished',
    },
  ];
  const r = verifyResults(jolpi, statsF1);
  assert(r.success === false, 'expected mismatch');
  assert(
    r.mismatches.some((m) => m.includes('position mismatch') && m.includes('Verstappen')),
    'detects position mismatch',
  );
  assert(
    r.mismatches.some((m) => m.includes('points mismatch') && m.includes('Verstappen')),
    'detects points mismatch',
  );
  assert(
    r.mismatches.some((m) => m.includes('piastri') && m.includes('missing in StatsF1')),
    'detects missing in StatsF1',
  );
  assert(
    r.mismatches.some((m) => m.includes('leclerc') && m.includes('missing in Jolpi')),
    'detects missing in Jolpi',
  );
}
console.log('PASS: verifyResults');

// --- getStatsF1Results with mocked fetch ---
async function testGetStatsF1Results(): Promise<void> {
  const originalFetch = globalThis.fetch;
  try {
    await expectReject(() => getStatsF1Results(0), 'round 0 out of bounds');
    await expectReject(() => getStatsF1Results(23), 'round 23 out of bounds');

    // HTTP error
    globalThis.fetch = (async () =>
      new Response('Not Found', { status: 404, statusText: 'Not Found' })) as any;
    await expectReject(() => getStatsF1Results(1), 'HTTP 404');

    // Missing table
    globalThis.fetch = (async () =>
      new Response('<html><body>No table here</body></html>', { status: 200 })) as any;
    await expectReject(() => getStatsF1Results(1), 'missing GV_Stats table');

    // Valid table with header, empty row, finished, ab, np, nq, dsq, nc
    const sampleHtml = `
      <html><body>
        <table id="ctl00_CPH_Main_GV_Stats">
          <tr><thead><th>Pos</th><th>N°</th><th>Driver</th><th>Team</th><th>Tyre</th><th>Laps</th><th>Time</th><th>Pts</th></tr></tr>
          <tr>
            <td>1</td><td>1</td><td><a>Max VERSTAPPEN</a></td><td>Red Bull</td><td>P</td><td>58</td><td>1:30:00</td><td>25</td>
          </tr>
          <tr>
            <td>2</td><td>4</td><td><a>Lando&nbsp;NORRIS</a></td><td>McLaren</td><td>P</td><td>58</td><td>+2.345</td><td>1 8</td>
          </tr>
          <tr>
            <td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td>
          </tr>
          <tr>
            <td>ab</td><td>16</td><td><a>Charles LECLERC</a></td><td>Ferrari</td><td>P</td><td>22</td><td>Engine</td><td></td>
          </tr>
          <tr>
            <td>np</td><td>14</td><td><a>Fernando ALONSO</a></td><td>Aston Martin</td><td>P</td><td>0</td><td></td><td></td>
          </tr>
          <tr>
            <td>nq</td><td>99</td><td><a>Unknown Driver</a></td><td>Team X</td><td>P</td><td>0</td><td></td><td></td>
          </tr>
          <tr>
            <td>dsq</td><td>63</td><td><a>George RUSSELL</a></td><td>Mercedes</td><td>P</td><td>58</td><td>Underweight</td><td></td>
          </tr>
          <tr>
            <td>nc</td><td>44</td><td><a>Lewis HAMILTON</a></td><td>Ferrari</td><td>P</td><td>35</td><td>+23 Laps</td><td></td>
          </tr>
        </table>
      </body></html>
    `;
    let requestedUrl = '';
    globalThis.fetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response(sampleHtml, { status: 200 });
    }) as any;

    const results = await getStatsF1Results(1);
    assert(
      requestedUrl === 'https://www.statsf1.com/en/2026/australie/classement.aspx',
      `expected australie URL, got ${requestedUrl}`,
    );
    assert(
      results.length === 7,
      `expected 7 parsed rows (header & blank skipped), got ${results.length}`,
    );

    assert(
      results[0].position === '1' &&
        results[0].driverId === 'max_verstappen' &&
        results[0].points === 25 &&
        results[0].status === 'Finished',
      'row 0 finished',
    );
    assert(
      results[1].position === '2' &&
        results[1].driverId === 'norris' &&
        results[1].points === 18 &&
        results[1].driverName === 'Lando NORRIS',
      'row 1 strips nbsp and spaces in points',
    );
    assert(
      results[2].position === 'ab' && results[2].status === 'Engine' && results[2].laps === 22,
      'row 2 retired with reason',
    );
    assert(results[3].position === 'np' && results[3].status === 'Did Not Start', 'row 3 DNS');
    assert(
      results[4].position === 'nq' &&
        results[4].status === 'Did Not Qualify' &&
        results[4].driverId === null,
      'row 4 DNQ unknown driver',
    );
    assert(results[5].position === 'dsq' && results[5].status === 'Disqualified', 'row 5 DSQ');
    assert(results[6].position === 'nc' && results[6].status === 'Not Classified', 'row 6 NC');

    console.log('PASS: getStatsF1Results HTML parsing');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

testGetStatsF1Results()
  .then(() => console.log('verify-statsf1: all assertions passed'))
  .catch((err) => {
    console.error('FAIL:', err.message);
    process.exit(1);
  });
