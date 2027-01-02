/**
 * @fileoverview Captured live CDX fixtures for revisit resolution under the 1,000-row digest cap (#162).
 * @module tests/fixtures/cdx-revisit-captures
 */

import { EMPTY_BODY_DIGEST, FOLLOWUP_CDX_LIMIT } from '@/services/wayback/cdx-revisits.js';

export const CC_URL = 'https://creativecommons.org/licenses/by/4.0/';
export const APACHE_URL = 'https://www.apache.org/licenses/LICENSE-2.0.txt';

export const CC_DIGESTS = {
  ewiz: 'EWIZRO456JVY4ME3DKLXH7XZAKOSXWO7',
  pjwu: 'PJWUHRINBPDYPFYTIGDQCI52GJBEBM7U',
  z4ex: 'Z4EXH2N2H7FPUVG2HLWKOL62IADNHJKH',
  nsqf: 'NSQFVFS7JSPMRVNONK2KZISRENAKOSKJ',
} as const;

export const APACHE_DIGESTS = {
  empty: EMPTY_BODY_DIGEST,
  cznq: 'CZNQ7Y3WBOBGUJDZPX2BZNZGKS72GGKK',
  fofy: 'FOFYCURJVKFGDZED7NF2AWELRNWESGEQ',
} as const;

const HISTORY_HEADER = ['timestamp', 'statuscode', 'mimetype', 'original', 'digest', 'length'];
const FOLLOWUP_HEADER = ['timestamp', 'original', 'statuscode', 'mimetype', 'digest'];

/** Capture 01: CC newest-first to 20220424 (leads with EWIZRO revisit). */
export const CC_NEWEST_20220424: string[][] = [
  HISTORY_HEADER,
  [
    '20220424231201',
    '-',
    'warc/revisit',
    'http://creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.ewiz,
    '625',
  ],
  ['20220423230542', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220422233706', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '651'],
  ['20220421233039', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10786'],
  ['20220420231303', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220419234153', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '685'],
  ['20220418235923', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10806'],
  ['20220417221517', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10807'],
  ['20220416225052', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10992'],
  ['20220415234725', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220414232709', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '651'],
  ['20220413230146', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '684'],
  ['20220412232808', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10808'],
  [
    '20220411230347',
    '-',
    'warc/revisit',
    'http://creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.ewiz,
    '600',
  ],
  ['20220410232055', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10810'],
  ['20220409235001', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10809'],
  ['20220408235356', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10810'],
  ['20220407215801', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10807'],
  ['20220406222617', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11065'],
  ['20220405230109', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220404235747', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220403230856', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10809'],
  [],
  ['eJzLL0rXSS5KTSzJLEtNzs_Nzc8r1tTPyUxOzStOLdZPqtQ30TNQMDIwMjIwARLGxmYmJgDgbRAf'],
];

/** Capture 08: CC newest-first to 20220424 with !digest:EWIZRO (exposes PJWU revisit). */
export const CC_AFTER_EXCLUDE_EWIZ_APR24: string[][] = [
  HISTORY_HEADER,
  [
    '20220424231156',
    '-',
    'warc/revisit',
    'https://creativecommons.org/licenses/by/4.0',
    CC_DIGESTS.pjwu,
    '671',
  ],
  ['20220423230542', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220422233706', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '651'],
  ['20220421233039', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10786'],
  ['20220420231303', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220419234153', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '685'],
  ['20220418235923', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10806'],
  ['20220417221517', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10807'],
  ['20220416225052', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10992'],
  ['20220415234725', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220414232709', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '651'],
  ['20220413230146', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '684'],
  ['20220412232808', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10808'],
  ['20220411224746', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10810'],
  ['20220410232055', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10810'],
  ['20220409235001', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10809'],
  ['20220408235356', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10810'],
  ['20220407215801', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10807'],
  ['20220406222617', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11065'],
  ['20220405230109', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220404235747', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  ['20220403230856', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10809'],
  [],
  ['eJzLL0rXSS5KTSzJLEtNzs_Nzc8r1tTPyUxOzStOLdZPqtQ30TNQMDIwMjIwARLGxmYmJgDgbRAf'],
];

/** Capture 12: CC newest-first to 20220424 with !digest:(EWIZRO|PJWU) -> 20220424221459 revisit. */
export const CC_AFTER_EXCLUDE_BOTH_APR24: string[][] = [
  HISTORY_HEADER,
  ['20220424221459', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220423230542', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '687'],
  ['20220422233706', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '651'],
  ['20220421233039', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10786'],
  ['20220420231303', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '683'],
  [],
  ['eJzLL0rXSS5KTSzJLEtNzs_Nzc8r1tTPyUxOzStOLdZPqtQ30TNQMDIwMjIwMbQ0MjYxNDUGAOCcECM'],
];

/** Capture 02: CC March 2022 oldest-first (days 5, 6, 16 lead with EWIZRO revisits). */
export const CC_MARCH_2022: string[][] = [
  HISTORY_HEADER,
  ['20220301002830', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11202'],
  ['20220302002504', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11207'],
  ['20220303010140', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11201'],
  ['20220304010121', '-', 'warc/revisit', CC_URL, CC_DIGESTS.nsqf, '789'],
  [
    '20220305000309',
    '-',
    'warc/revisit',
    'http://creativecommons.org/licenses/by/4.0',
    CC_DIGESTS.ewiz,
    '604',
  ],
  [
    '20220306002336',
    '-',
    'warc/revisit',
    'http://creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.ewiz,
    '607',
  ],
  ['20220307001810', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '691'],
  [
    '20220308000349',
    '200',
    'text/html',
    'https://www.creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.z4ex,
    '9477',
  ],
  ['20220309002232', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10815'],
  ['20220310004012', '-', 'warc/revisit', CC_URL, CC_DIGESTS.nsqf, '798'],
  ['20220311003426', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10932'],
  ['20220312005148', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '684'],
  ['20220313000239', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10937'],
  ['20220314000646', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '655'],
  ['20220315000626', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11068'],
  [
    '20220316002451',
    '-',
    'warc/revisit',
    'http://creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.ewiz,
    '582',
  ],
  ['20220317005253', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '669'],
  ['20220318000034', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '10940'],
  ['20220319002408', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '670'],
  ['20220320002251', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '681'],
  ['20220321001240', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '688'],
  ['20220322000657', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '656'],
  ['20220323004035', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '650'],
  ['20220324010114', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '9449'],
  ['20220325001228', '200', 'text/html', CC_URL, CC_DIGESTS.z4ex, '11023'],
  [
    '20220326001848',
    '-',
    'warc/revisit',
    'https://www.creativecommons.org/licenses/by/4.0/',
    CC_DIGESTS.z4ex,
    '666',
  ],
  ['20220327010130', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11202'],
  ['20220328000155', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11206'],
  ['20220329000419', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11211'],
  ['20220330000129', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11207'],
  ['20220331000155', '200', 'text/html', CC_URL, CC_DIGESTS.nsqf, '11207'],
];

/** CC March 2022 with !digest:EWIZRO (reveals 20220306002342 verified revisit on March 6). */
export const CC_MARCH_2022_AFTER_EXCLUDE_EWIZ: string[][] = CC_MARCH_2022.map((row) => {
  if (row[0] === '20220305000309') {
    return ['20220305001512', '-', 'warc/revisit', CC_URL, CC_DIGESTS.nsqf, '790'];
  }
  if (row[0] === '20220306002336') {
    return ['20220306002342', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '689'];
  }
  if (row[0] === '20220316002451') {
    return ['20220316003105', '-', 'warc/revisit', CC_URL, CC_DIGESTS.z4ex, '674'];
  }
  return row;
});

/** Capture 03: Apache LICENSE-2.0.txt March 2023 at collapse=timestamp:14. */
export const APACHE_MARCH_2023_TS14: string[][] = [
  HISTORY_HEADER,
  [
    '20230305230413',
    '-',
    'warc/revisit',
    'http://www.apache.org/licenses/LICENSE-2.0.txt',
    APACHE_DIGESTS.empty,
    '723',
  ],
  ['20230306111014', '200', 'text/plain', APACHE_URL, APACHE_DIGESTS.cznq, '5226'],
  [
    '20230306212511',
    '-',
    'warc/revisit',
    'https://apache.org/licenses/LICENSE-2.0.txt',
    APACHE_DIGESTS.cznq,
    '1112',
  ],
  [
    '20230315041729',
    '-',
    'warc/revisit',
    'http://www.apache.org/licenses/LICENSE-2.0.txt',
    APACHE_DIGESTS.empty,
    '726',
  ],
  ['20230320121745', '200', 'text/plain', APACHE_URL, APACHE_DIGESTS.fofy, '4942'],
  ['20230321134917', '200', 'text/plain', APACHE_URL, APACHE_DIGESTS.fofy, '4972'],
  [
    '20230324040037',
    '-',
    'warc/revisit',
    'http://www.apache.org/licenses/LICENSE-2.0.txt',
    APACHE_DIGESTS.empty,
    '724',
  ],
  ['20230324040041', '200', 'text/plain', APACHE_URL, APACHE_DIGESTS.cznq, '5230'],
  ['20230326094529', '200', 'text/plain', APACHE_URL, APACHE_DIGESTS.fofy, '4903'],
];

/** Apache March 2023 at collapse=timestamp:14 with !digest:3I42... excluded. */
export const APACHE_MARCH_2023_TS14_EXCLUDED: string[][] = APACHE_MARCH_2023_TS14.filter(
  (row, index) => index === 0 || row[4] !== APACHE_DIGESTS.empty,
);

/** Build a 1,000-row capped follow-up matching Captures 04, 09, or 11. */
export function buildCappedFollowUpRows(
  original: string,
  statuscode: string,
  mimetype: string,
  digest: string,
  count = FOLLOWUP_CDX_LIMIT,
): string[][] {
  return [
    FOLLOWUP_HEADER,
    ...Array.from({ length: count }, (_, i) => {
      const sec = String(i % 60).padStart(2, '0');
      const min = String(Math.floor(i / 60) % 60).padStart(2, '0');
      const hr = String(Math.floor(i / 3600)).padStart(2, '0');
      return [`20200410${hr}${min}${sec}`, original, statuscode, mimetype, digest];
    }),
  ];
}

/**
 * Capture 06 shape: 1,000 alternating 200 rows across two mixed digests under collapse=digest
 * (CDX collapses consecutive identical digests only, so alternating digests still hit limit=1000).
 */
export function buildAlternatingPositiveRows(
  original: string,
  digestA: string,
  digestB: string,
  statuscode = '200',
  mimetype = 'text/html',
  count = FOLLOWUP_CDX_LIMIT,
): string[][] {
  return [
    FOLLOWUP_HEADER,
    ...Array.from({ length: count }, (_, i) => {
      const sec = String(i % 60).padStart(2, '0');
      const min = String(Math.floor(i / 60) % 60).padStart(2, '0');
      const hr = String(Math.floor(i / 3600)).padStart(2, '0');
      return [
        `20201214${hr}${min}${sec}`,
        original,
        statuscode,
        mimetype,
        i % 2 === 0 ? digestA : digestB,
      ];
    }),
  ];
}
