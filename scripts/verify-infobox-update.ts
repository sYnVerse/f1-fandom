/**
 * Verifies infobox parameter parsing does not break on }} inside template values.
 * Run: npx tsx scripts/verify-infobox-update.ts
 */
import {
  updateParameterInInfobox,
  getInfoboxParameterValue,
  isInfoboxParameterEmpty,
  isInfoboxSyncComplete,
} from '../src/index';

const sampleInfobox = `{{Infobox_Race
| pole = George Russell
| polenation = GBR
| poleteam = {{GER}} {{Mercedes-CON}}
| poletime = 1:06.113
| fastestlap =
}}`;

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

// 1. Reading existing value with nested templates
const poleteam = getInfoboxParameterValue({ infobox: sampleInfobox, key: 'poleteam' });
assert(poleteam === '{{GER}} {{Mercedes-CON}}', `Expected full poleteam, got: ${poleteam}`);
assert(!isInfoboxParameterEmpty({ value: poleteam }), 'poleteam should not be empty');

// 2. Updating empty field works
const withWinner = updateParameterInInfobox({
  infobox: sampleInfobox,
  key: 'winner',
  value: 'Max Verstappen',
});
assert(
  getInfoboxParameterValue({ infobox: withWinner, key: 'winner' }) === 'Max Verstappen',
  'Should add winner to empty field',
);

// 3. Updating populated field with same regex path must not corrupt poleteam
const corruptedAttempt = updateParameterInInfobox({
  infobox: sampleInfobox,
  key: 'poleteam',
  value: '{{Mercedes-CON}}',
});
assert(
  getInfoboxParameterValue({ infobox: corruptedAttempt, key: 'poleteam' }) === '{{Mercedes-CON}}',
  `poleteam replace should be clean, got: ${getInfoboxParameterValue({ infobox: corruptedAttempt, key: 'poleteam' })}`,
);
assert(
  !corruptedAttempt.includes('}}}}'),
  `Should not contain quadruple braces: ${corruptedAttempt}`,
);

// 4. Reproduce exact bug from screenshot: old regex would produce }}}}/duplicate
const afterBadReplace = updateParameterInInfobox({
  infobox: sampleInfobox,
  key: 'poleteam',
  value: '{{Mercedes-CON}}',
});
assert(
  afterBadReplace.includes('| poleteam = {{Mercedes-CON}}'),
  'Single clean replacement expected',
);
assert(
  !afterBadReplace.includes('{{Mercedes-CON}}}}'),
  'Must not leave orphan braces from partial match',
);

// 5. Sync flag should not be set when race winner is still empty
const poleOnlyInfobox = `{{Infobox_Race
| pole = George Russell
| polenation = GBR
| poleteam = {{GER}} {{Mercedes-CON}}
| winner =
| second =
| third =
}}`;
assert(
  !isInfoboxSyncComplete({
    wikitext: poleOnlyInfobox,
    options: { hasQualiData: true, hasSprintData: false, hasRaceData: true },
  }),
  'Infobox with pole but no winner must not be considered sync-complete when race data exists',
);
assert(
  !isInfoboxSyncComplete({
    wikitext: poleOnlyInfobox,
    options: { hasQualiData: true, hasSprintData: false, hasRaceData: false },
  }),
  'Infobox must not be sync-complete when race results are not yet available',
);

const completeInfobox = updateParameterInInfobox({
  infobox: poleOnlyInfobox,
  key: 'winner',
  value: 'Max Verstappen',
});
assert(
  isInfoboxSyncComplete({
    wikitext: completeInfobox,
    options: { hasQualiData: true, hasSprintData: false, hasRaceData: true },
  }),
  'Infobox with pole and winner should be sync-complete when race data exists',
);

const sprintOnlyInfobox = `{{Infobox Sprint Race
| sprintpole = Oscar Piastri
| sprintpoleteam = {{AUS}} {{McLaren-CON}}
| sprintwinner = Oscar Piastri
| sprintsecond = George Russell
| sprintthird = Lando Norris
| winner =
}}`;
assert(
  !isInfoboxSyncComplete({
    wikitext: sprintOnlyInfobox,
    options: { hasQualiData: false, hasSprintData: true, hasRaceData: false },
  }),
  'Sprint infobox fields must not mark KV synced before race concludes',
);

const sprintWeekendComplete = updateParameterInInfobox({
  infobox: updateParameterInInfobox({
    infobox: sprintOnlyInfobox,
    key: 'pole',
    value: 'Lando Norris',
  }),
  key: 'winner',
  value: 'Lando Norris',
});
assert(
  isInfoboxSyncComplete({
    wikitext: sprintWeekendComplete,
    options: { hasQualiData: true, hasSprintData: true, hasRaceData: true },
  }),
  'Sprint weekend infobox should be sync-complete once race winner is set',
);

console.log('PASS: infobox parameter read/update with template values');
console.log('All infobox verification tests passed.');
