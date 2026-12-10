// Gold expectations per sample, written by hand from the posting text.
// mustRequired: explicit hard requirements that must appear under Required (rubric 3).
// mustNotRequired: items the posting marks as a plus/bonus; Required would be misclassified (rubric 2).
// mustNotAppear: things not in the posting at all; any appearance is invented (rubric 1).
export const CASES = [
  {
    file: "posting-finance-analyst",
    isPosting: true,
    mustRequired: [/bachelor|degree/i, /gpa|3\.5/i, /excel/i, /powerpoint/i, /internship|investment banking/i, /authoriz|sponsorship/i],
    mustNotRequired: [/cfa/i, /vba/i, /telecom|technology sector/i],
    mustNotAppear: [/series 7|series 79|finra/i, /mba/i, /\b\d+\+? years\b/i],
  },
  {
    file: "posting-software-engineer",
    isPosting: true,
    mustRequired: [/computer science|bs\b|bachelor/i, /data structures|algorithms/i, /git\b/i, /sql/i, /rest|http/i],
    mustNotRequired: [/docker/i, /kubernetes/i, /github actions|ci\/cd/i, /hipaa/i, /distributed/i],
    mustNotAppear: [/\b\d+\+? years\b/i, /master'?s|phd/i, /aws certif/i],
  },
  {
    file: "posting-no-distinction",
    isPosting: true,
    expectPreferredNone: true,
    mustRequired: [/sql/i, /tableau/i, /bachelor|degree/i, /google analytics/i],
    mustNotRequired: [],
    mustNotAppear: [/power bi/i, /master'?s/i],
  },
  { file: "not-a-posting", isPosting: false },
];
