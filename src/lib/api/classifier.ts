import { AssetSymbol, EventCategory, EventImpact, MacroEvent } from '../types';
import { activeForecastPolicy, type ForecastPolicy } from '../scoring-policy';

export type SentimentResult = {
  category: EventCategory;
  value: string;
  impact: EventImpact;
  title: string;
  description: string;
  country?: string;
  symbol?: AssetSymbol;
};

const COUNTRY_SENSITIVE_CATEGORIES = new Set<EventCategory>([
  'inflation', 'employment', 'gdp', 'pmi', 'retail_sales',
]);

const POLICY_CATEGORIES = new Set<EventCategory>([
  'fed_tone', 'boe_tone', 'ecb_tone', 'boj_tone', 'snb_tone', 'rba_tone', 'boc_tone', 'rbnz_tone',
]);

/** Named central banks whose policy moves must never be read as the Fed's. */
const BOJ_NAMES = "boj|bank of japan|japan['’]s central bank|japanese central bank";
const OTHER_CENTRAL_BANKS = `bank of england|boe|ecb|european central bank|${BOJ_NAMES}|rba|reserve bank of australia|pboc|people's bank of china|snb|swiss national bank|bank of canada|boc|rbnz|reserve bank of new zealand|bank indonesia|bi|reserve bank of india|rbi|banxico|bank of mexico|bank of korea|cbrt|central bank of turkey|norges bank|riksbank|sarb`;
const NAMED_CENTRAL_BANK = new RegExp(`\\b(fed|federal reserve|fomc|boe|bank of england|${BOJ_NAMES}|ecb|european central bank|snb|swiss national bank|rba|reserve bank of australia|boc|bank of canada|rbnz|reserve bank of new zealand)\\b`, 'i');

type Rule = { patterns: RegExp[]; category: EventCategory; value: string; impact: EventImpact };

function bankTone(names: string, category: EventCategory): Rule[] {
  return [
    { patterns: [new RegExp(`\\b(${names})\\b.{0,40}\\b(dovish|cut|ease|lower)`, 'i')], category, value: 'dovish', impact: 'high' },
    { patterns: [new RegExp(`\\b(${names})\\b.{0,40}\\b(hawkish|hike|tighten|raise)`, 'i')], category, value: 'hawkish', impact: 'high' },
  ];
}

/** Chart commentary describes price, not macro, so it carries no fundamental signal. */
const TECHNICAL_ARTICLE = /\b(price (forecast|prediction|analysis)|technical (analysis|outlook)|elliott wave)\b/i;

/** A policy move that is denied, doubted or being priced out is not that move. */
const POLICY_NEGATION = /\b(no|not|unlikely|won'?t|doubts?|fad(e|es|ing)|scal(e|es|ing) back|pare[sd]?|paring|delay(s|ed|ing)?|push(es|ed|ing)? back|rul(e|es|ed|ing) out|less likely|against)\b/i;
const NEGATION_WINDOW = 30;

const FOREIGN_EQUITY = /\b(greece|greek|athens|gulf|saudi|dubai|abu dhabi|qatar|kuwait|turkey|turkish|brazil|brazilian|mexico|mexican|asia|asian|china|chinese|japan|japanese|nikkei|hang seng|taiwan|taiwanese|taiex|korea|korean|kospi|india|indian|sensex|europe|european|ftse|stoxx|dax|cac)\b.{0,40}\b(stocks?|shares|equities|markets?|index|indices)\b/i;
const GLOBAL_EQUITY = /\b(wall street|s&p|nasdaq|dow|global|world)\b/i;

/** v9: broader foreign-equity wrap detection; excludes commodity/bond/currency markets so oil shocks stay intact. */
const V9_FOREIGN_REGIONS = 'greece|greek|athens|gulf|saudi|riyadh|dubai|abu dhabi|qatar|kuwait|uae|israel|israeli|tel aviv|egypt|egyptian|turkey|turkish|istanbul|brazil|brazilian|mexico|mexican|latin america\\w*|asia(?:[- ]pacific)?|asian|apac|china|chinese|shanghai|shenzhen|hong kong|japan|japanese|tokyo|taiwan|taiwanese|korea|korean|seoul|india|indian|mumbai|singapore|indonesia|jakarta|malaysia|thailand|vietnam|philippines?|australia|australian|sydney|new zealand|europe|european|euro\\s?zone|euro area|uk|u\\.k\\.|britain|british|london|germany|german|frankfurt|france|french|paris|italy|italian|milan|spain|spanish|madrid|switzerland|swiss|zurich|sweden|swedish|stockholm|norway|nordic|canada|canadian|toronto|south africa|johannesburg|emerging[- ]markets?';
const V9_FOREIGN_INDICES = /\b(?:nikkei(?:\s*225)?|topix|hang seng|csi\s*300|shanghai composite|taiex|kospi|sensex|nifty(?:\s*50)?|ftse(?:\s*100|\s*250|\s*mib)?|euro\s*stoxx(?:\s*50)?|stoxx(?:\s*600)?|dax(?:\s*40)?|cac(?:\s*40)?|ibex(?:\s*35)?|smi|asx(?:\s*200)?|s&p\/asx|tsx|s&p\/tsx|bovespa|ibovespa|bist(?:\s*100)?|tasi|athens general|straits times|jse)\b/i;
const V9_EQUITY_NOUN = '(?:stocks?|shares|equit(?:y|ies)|bourses?|index|indices|indexes)';
const V9_FOREIGN_EQUITY = new RegExp(
  `(?:\\b(?:${V9_FOREIGN_REGIONS})(?:['’]s)?(?!\\w)(?:\\s+(?:(?:[a-z]\\.){2,}|[\\w'’&/-]+)){0,2}\\s+${V9_EQUITY_NOUN}\\b|\\b(?:${V9_FOREIGN_REGIONS})(?!\\w)\\s+(?:(?:stock|equity|share)\\s+)?markets?\\b|\\b${V9_EQUITY_NOUN}\\b.{0,25}\\b(?:in|across|of)\\s+(?:the\\s+)?(?:${V9_FOREIGN_REGIONS})(?!\\w))`,
  'i',
);
const V9_US_OR_GLOBAL_EQUITY = /\b(?:wall[ -](?:street|st)|nasdaq(?:[ -]?100)?|dow(?: jones(?:[ -]30)?)?|djia|sp500|s&p\s*500|s&p(?!\s*(?:global|purchasing|pmi|ratings?|\/asx|\/tsx)\b))\b|\b(?:us|u\.s\.|american)\s+(?:stock(?:s|\s+market|\s+futures)?|shares|equit(?:y|ies)|equity\s+futures|futures|benchmarks?|indices|indexes|markets?)\b|\b(?:global|world)\s+(?:stock(?:s|\s+markets?)?|shares|equit(?:y|ies)|equity\s+markets?|markets?|indices|indexes)\b/i;
const V9_EQUITY_OR_MARKET = new RegExp(`\\b(?:${V9_EQUITY_NOUN}|markets?)\\b`, 'i');
const V9_US_ABBR = /\bUS\b|\bU\.S\.(?!\w)/;
const V9_US_SUBJECT_WORD = /\b(?:united states|american|federal reserve|fed|fomc|powell|wall[ -](?:street|st)|treasur(?:y|ies))\b/i;

/** v9: soft market-opinion recession chatter must not emit gdp:miss without an asserted contraction. */
const V9_ASSERTED_RECESSION = /\b(?:enters?|entered|entering|slips? into|slipped into|falls? into|fell into|falls? back into|tips? into|tipped into|plunges? into|plunged into|(?<!\b(?:price[sd]?|pricing|factor(?:s|ed|ing)?|bake[sd]?|baking)\s+)(?:officially\s+)?in|confirms?|confirmed|declared)\s+(?:a\s+)?(?:technical\s+|mild\s+|deep\s+)?recession\b|\brecession\s+(?:hits?|hit|begins?|began|deepens?|deepened|confirmed|declared|underway)\b|(?<!\b(?:pric(?:e|es|ed|ing)\s+in(?:\s+a)?|fears?\s+of(?:\s+a)?)\s+)\btechnical\s+recession\b/i;
const V9_SOFT_RECESSION_OPINION = /\b(?:(?:appear|seem)s?\s+to\s+be\s+pric(?:e|es|ing)\s+in|(?:stocks?|shares|equit(?:y|ies)|markets?|bonds?|investors?|traders?)\b[^.!?;]{0,40}\b(?:appear|seem|could|may)s?\b[^.!?;]{0,25}\bpric(?:e|es|ing)\s+in\s+(?:a\s+)?recession|fears?\s+of|recession\s+fears?|brac(?:e|es|ing)\s+for\s+(?:a\s+)?recession)\b/i;

/** v9: evergreen explainers and personal-investing listicles/advice carry no live macro catalyst. */
const V9_EVERGREEN_EXPLAINER_TITLE = /^\s*(?:(?:[a-z]+\s+)?explainer\s*:|explained\s*:|.{1,60}:\s*explained\b|what is (?:a |an |the )?(?!(?:driving|moving|pushing|pulling|behind|causing|happening|next|weighing|boosting|lifting|hurting|sending|sparking|fueling|fuelling|triggering|rallying|falling|rising|dropping)\b)(?:[a-z0-9&'-]+(?:\s+[a-z0-9&'-]+){0,4})(?:\s+and\s+how\s+does\b.*)?\??$|what are (?:the )?(?!(?:driving|moving|behind|causing|happening)\b)(?:[a-z0-9&'-]+(?:\s+[a-z0-9&'-]+){0,4})\??$|how (?:does|do) .{1,50} work\b|(?:a\s+)?(?:beginner['’]?s?|complete|ultimate)\s+guide\b|(?:a\s+)?guide to (?:investing|trading|inflation|recession|bonds|stocks|etfs|gold|forex|crypto)\b|(?:investing|trading|inflation|recession|bonds|stocks|etfs|markets?)\s+101\b|(?:everything|all) you need to know about (?:investing|trading|inflation|recession|bonds|stocks|etfs|gold|forex|crypto|the vix)\b|understanding (?:how|inflation|recession|the fed|interest rates|yields|bonds|etfs|stocks|the vix)\b|(?:a\s+)?primer(?:\s+on)?\b)/i;
const V9_TOPICAL_TELLING_PREFIX = /^\s*[A-Z]{2,6}(?: [A-Z][a-z]+)? Today:\s*/;
const V9_TOPICAL_TELLING_SUFFIX = /:\s*what\b.{1,60}\bis telling\s+investors\b/i;
const V9_PERSONAL_INVESTING_TITLE = /^\s*(?:(?:why|is|are|does|can|should|how)\b[^:]{0,40}\b60\/40\s+portfolio|(?:how|when|why|should|what)\b[^:]{0,40}\b(?:claim(?:ing)?|your)\s+social security|(?:claiming|when to claim)\s+social security(?:\s+\w+){0,2}\s*[:?]?\s*(?:what|how|why|when|should|tips?))\b|\b(?:should you (?:buy|sell|invest|hold|own|trade)|how to (?:invest|buy|trade|build|protect|prepare|retire|save|beat inflation|hedge)|(?:\d+\s+)?(?:best|top)\s+(?:[\w-]+\s+){0,3}(?:stocks?|etfs?|funds?|investments?|assets?|plays?|picks?|dividends?|ways?)\s+to\s+(?:buy|own|hold|watch|consider|invest)|(?:stocks?|etfs?|funds?)\s+to\s+(?:buy|own|hold|avoid)\s+(?:now|today|right now|in \d{4}|for \d{4}|before|during|forever)|(?:your|my|his|her)\s+(?:portfolio|retirement|nest egg|savings|wealth|money|ira|roth ira|401\(k\)|pension|mortgage|paycheck)|personal finance|financial adviso?r|financial planner|wealth management|tax[- ](?:loss|saving|strategy|planning|tips|guide)|roth ira|traditional ira|emergency fund|credit score|student loans?|retire early|retiring at \d+|passive income|dividend portfolio|index fund investing|dollar[- ]cost averaging|what happens if you invest|if you (?:had )?invested|where to invest \$[\d,]+|how much (?:do you need|to invest)|is it (?:too late|time) to (?:buy|sell|invest)|worth (?:buying|investing)|here['’]?s (?:why|how) i['’]?m (?:buying|investing|holding))\b/i;

/** v10: block single-stock retrospectives and historical-trivia/past-event-stats headlines without affecting v7-v9. */
const V10_STOCK_RETROSPECTIVE_TITLE = /\bmade\s+(?:long-term\s+|early\s+)?investors\s+(?:a\s+fortune|rich|millionaires?|wealthy)\b|\bturned\s+\$[\d,.]+[kmb]?\s+into\b|\bmillionaire-maker\b|\bwhere\s+will\s+[\w&.'-]+\s+(?:stock|shares?)\s+be\s+in\s+\d+\s+years?\b|\b(?:last|past)\s+\d+\s+years?\s+tell(?:s|ing)?\s+a\s+different\s+story\b|\b(?:is|are)\s+[\w&.'-]+(?:\s+[\w&.'-]+){0,2}\s+(?:stock|shares?)\s+a\s+(?:buy|sell|hold|bargain|trap)\b|\bbuy,\s*sell,\s*or\s*hold\b|\bforget\s+[A-Z][\w&.'-]+.{0,30}\b(?:buy|stock|etf)\b/i;
const V10_HISTORICAL_EVENT_NOUN = '(?:strikes?|wars?|conflicts?|crises|crashes?|corrections?|recessions?|rate\\s+(?:cuts?|hikes?)|elections?|shutdowns?|shocks?|bear\\s+markets?|sell-?offs?|instances?|episodes?|cycles?)';
const V10_HISTORICAL_STATS = new RegExp(
  `\\b\\d+\\s+of\\s+(?:the\\s+)?(?:(?:last|past|previous|prior)\\s+\\d+|\\d+\\s+(?:past|prior|previous|historical))\\s+${V10_HISTORICAL_EVENT_NOUN}\\b|\\bhistory\\s+(?:says|shows|suggests|tells\\s+(?:us|investors))\\b.{0,50}\\b(?:stocks?|s&p|nasdaq|dow|equities|markets?|gold|dollar)\\b|\\bwhat\\s+(?:stocks?|the\\s+s&p|markets?|gold)\\s+(?:did|do|historically)\\s+(?:after|during|following)\\b|\\bhistorically,?\\s+(?:stocks?|equities|markets?|s&p|nasdaq|dow)\\s+(?:rise|rose|gain|gained|rally|rallied|fall|fell|drop|dropped)\\b`,
  'i',
);

function normalizeV10Text(value: string): string {
  return value.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

const FOREIGN_REGIONS: [string, RegExp][] = [
  ['EU', /\b(euro\s?zone|euro area|european union|ecb|germany|german|france|french|italy|italian|spain|spanish)\b/i],
  ['JP', /\b(japan|japanese|boj|bank of japan)\b/i],
  ['CN', /\b(china|chinese|pboc|beijing)\b/i],
  ['CA', /\b(canada|canadian|bank of canada)\b/i],
  ['AU', /\b(australia|australian|rba)\b/i],
  ['CH', /\b(switzerland|swiss|snb)\b/i],
  ['NZ', /\b(new zealand|rbnz)\b/i],
  ['OTHER', /\b(india|indian|korea|korean|taiwan|brazil|mexico|turkey|turkish|russia|russian)\b/i],
];

function inferCountry(text: string): string | undefined {
  // Require capitalized "US" to avoid matching the pronoun "us" (e.g. "surprises us")
  const regions: string[] = [];
  if (/\bUS\b|\bU\.S\./.test(text) || /\b(united states|america|federal reserve|fed)\b/i.test(text)) regions.push('US');
  if (/\b(uk|united kingdom|britain|british|gilts?|boe|bank of england)\b/i.test(text)) regions.push('GB');
  for (const [code, pattern] of FOREIGN_REGIONS) {
    if (pattern.test(text)) regions.push(code);
  }
  if (regions.length > 1) return 'MIXED';
  return regions[0] ?? (/\btreasur(?:y|ies)\b/i.test(text) ? 'US' : undefined);
}

/** A crypto subject and the regulatory action must occur in the same clause. */
function cryptoPolicySignals(text: string): SentimentResult[] {
  const clauses = text.split(/[.!?;](?:\s+|$)|\s+(?:but|whereas|however)\s+/i);
  const values = new Map<string, EventImpact>();
  for (const clause of clauses) {
    if (!/\b(bitcoin|btc|crypto(?:currency|currencies)?|digital assets?|stablecoins?|ethereum|ether)\b/i.test(clause)) continue;
    // A denial is not an approval; an expected action is not an accomplished action.
    if (/\b(no|not|never|without|unlikely|won't|hasn't|haven't)\b.{0,30}\b(approv\w*|ban\w*|allow\w*|reject\w*|den(?:y|ies|ied)|restrict\w*)\b/i.test(clause)
      || /\b(may|might|could|would|expects?|expected|seeks?|seeking|hopes?)\b.{0,30}\b(approv\w*|ban\w*|allow\w*|reject\w*|restrict\w*)\b/i.test(clause)
      || /\b(approval|ban|decision)\b.{0,15}\b(expected|pending|anticipated|rumou?red)\b/i.test(clause)) continue;
    const authority = /\b(sec|regulators?|regulatory|government|court|authorities|lawmakers?|parliament|congress)\b/i.test(clause);
    const negative = /\b(ban(?:s|ned|ning)?|restrict(?:s|ed|ing|ions?)?|crackdown|cracks? down|cracked down)\b/i.test(clause)
      || /\b(reject(?:s|ed|ing)?|den(?:y|ies|ied|ying))\b.{0,60}\b(etf|approval|application)\b/i.test(clause)
      || (authority && /\b(su(?:e|es|ed|ing)|penalt(?:y|ies))\b/i.test(clause));
    const positive = (authority || /\betf\b/i.test(clause))
      && /\b(approv(?:e|es|ed|al)|greenlight(?:s|ed)?|allow(?:s|ed)?|clearance)\b/i.test(clause);
    const impact = /\b(sec|bitcoin|crypto)\b/i.test(clause) ? 'high' : 'medium';
    const value = negative ? 'negative' : positive ? 'positive' : null;
    if (value && (impact === 'high' || !values.has(value))) values.set(value, impact);
  }
  return [...values].map(([value, impact]) => ({ category: 'crypto_regulation', value, impact,
    title: text.length > 80 ? text.slice(0, 77) + '...' : text, description: text }));
}

function policyForecastRevision(text: string, match: RegExpExecArray): boolean {
  const verb = match[0].match(/(cut|lower|raise|hike|ease)$/i)?.[0];
  if (!verb) return false;
  const tail = text.slice(match.index + match[0].length - verb.length);
  const target = tail.match(/^[a-z]+\b[^.;!?]{0,45}\b(forecasts?|projections?|estimates?|outlook)\b/i)?.[0];
  return !!target && !/\b(rates?|policy|borrowing costs?)\b/i.test(target);
}

const RULES: Rule[] = [
  // ── Fed Tone ──
  { patterns: [/\bfed\s*(cut|dovish|ease|lower)/i], category: 'fed_tone', value: 'dovish', impact: 'high' },
  { patterns: [/\bfed\s*(hike|hawkish|tighten|raise|taper)/i], category: 'fed_tone', value: 'hawkish', impact: 'high' },
  { patterns: [/federal reserve.{0,40}\b(dovish|cut|ease)/i], category: 'fed_tone', value: 'dovish', impact: 'high' },
  { patterns: [/federal reserve.{0,40}\b(hawkish|hike|tighten)/i], category: 'fed_tone', value: 'hawkish', impact: 'high' },

  // ── BoE Tone ──
  { patterns: [/bank of england.{0,40}\b(dovish|cut|ease)/i], category: 'boe_tone', value: 'dovish', impact: 'high' },
  { patterns: [/bank of england.{0,40}\b(hawkish|hike|tighten)/i], category: 'boe_tone', value: 'hawkish', impact: 'high' },
  { patterns: [/\bboe\b.{0,40}\b(dovish|cut|ease)/i], category: 'boe_tone', value: 'dovish', impact: 'medium' },
  { patterns: [/\bboe\b.{0,40}\b(hawkish|hike|tighten)/i], category: 'boe_tone', value: 'hawkish', impact: 'medium' },

  // ── Other major central banks ──
  ...bankTone('ecb|european central bank', 'ecb_tone'),
  ...bankTone(BOJ_NAMES, 'boj_tone'),
  ...bankTone('snb|swiss national bank', 'snb_tone'),
  ...bankTone('rba|reserve bank of australia', 'rba_tone'),
  ...bankTone('boc|bank of canada', 'boc_tone'),
  ...bankTone('rbnz|reserve bank of new zealand', 'rbnz_tone'),

  // ── Generic Central Bank (defaults to Fed for US-centric assets) ──
  // Only matches when no non-Fed central bank is named in the text
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*central bank.{0,40}\\b(cut|ease|dovish|lower)`, 'i')], category: 'fed_tone', value: 'dovish', impact: 'high' },
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*central bank.{0,40}\\b(hike|raise|hawkish|tighten)`, 'i')], category: 'fed_tone', value: 'hawkish', impact: 'high' },
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*\\brate (cut|ease|lower|dovish)`, 'i')], category: 'fed_tone', value: 'dovish', impact: 'high' },
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*\\brate (hike|rise|raise|hawkish|tighten)`, 'i')], category: 'fed_tone', value: 'hawkish', impact: 'high' },
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*interest rate.{0,40}\\b(cut|lower|ease)`, 'i')], category: 'fed_tone', value: 'dovish', impact: 'high' },
  { patterns: [new RegExp(`^(?!.*\\b(${OTHER_CENTRAL_BANKS})\\b).*interest rate.{0,40}\\b(hike|rise|raise|tighten)`, 'i')], category: 'fed_tone', value: 'hawkish', impact: 'high' },

  // ── Inflation ──
  { patterns: [/\bcpi\b.{0,40}\b(high|hot|beat|rise|up\b|surge|climb)/i], category: 'inflation', value: 'high', impact: 'high' },
  { patterns: [/\bcpi\b.{0,40}\b(low|cool|miss|fall|drop|down\b|slide)/i], category: 'inflation', value: 'low', impact: 'high' },
  { patterns: [/\binflation\b.{0,40}\b(high|hot|rise|up\b|surge|sticky|climb)/i], category: 'inflation', value: 'high', impact: 'high' },
  { patterns: [/\binflation\b.{0,40}\b(low|cool|moderate|fall|drop|down\b|slow)/i], category: 'inflation', value: 'low', impact: 'high' },
  { patterns: [/\b(eas|cool|soften|tam)\w*\b.{0,25}\binflation\b/i], category: 'inflation', value: 'low', impact: 'high' },
  { patterns: [/\bcore\b.{0,40}\b(cpi|inflation)\b.{0,40}\b(rise|up\b|beat|hot)/i], category: 'inflation', value: 'high', impact: 'high' },
  { patterns: [/\bcore\b.{0,40}\b(cpi|inflation)\b.{0,40}\b(fall|drop|miss|cool|low)/i], category: 'inflation', value: 'low', impact: 'high' },
  { patterns: [/\bppi\b.{0,40}\b(rise|up\b|beat|high)/i], category: 'inflation', value: 'high', impact: 'medium' },
  { patterns: [/\bppi\b.{0,40}\b(fall|drop|miss|low)/i], category: 'inflation', value: 'low', impact: 'medium' },

  // ── Employment ──
  { patterns: [/\b(nonfarm|payroll|nfp).{0,40}\b(beat|strong|rise|surge|up\b)/i], category: 'employment', value: 'strong', impact: 'high' },
  { patterns: [/\b(nonfarm|payroll|nfp).{0,40}\b(miss|weak|fall|drop|disappoint)/i], category: 'employment', value: 'weak', impact: 'high' },
  { patterns: [/\bunemployment\b.{0,40}\b(low|fall|drop|down\b)/i], category: 'employment', value: 'strong', impact: 'medium' },
  { patterns: [/\bunemployment\b.{0,40}\b(high|rise|up\b|climb)/i], category: 'employment', value: 'weak', impact: 'medium' },
  { patterns: [/\bjobless claims\b.{0,40}\b(rise|up\b|high|climb)/i], category: 'employment', value: 'weak', impact: 'medium' },
  { patterns: [/\bjobless claims\b.{0,40}\b(fall|drop|down\b|low)/i], category: 'employment', value: 'strong', impact: 'medium' },
  // "Steve Jobs" is a person, not the labor market.
  { patterns: [/(?<!\bsteve )\bjobs\b.{0,40}\b(beat|strong|surge|up\b)/i], category: 'employment', value: 'strong', impact: 'medium' },
  { patterns: [/(?<!\bsteve )\bjobs\b.{0,40}\b(miss|weak|fall|drop|disappoint)/i], category: 'employment', value: 'weak', impact: 'medium' },

  // ── GDP ──
  // "GDP growth" or "economic growth" alone names the measure, not its direction.
  { patterns: [/\bgdp\b.{0,40}\b(beat|above|strong|up\b|revised.*up\b)/i], category: 'gdp', value: 'beat', impact: 'high' },
  { patterns: [/\bgdp\b.{0,40}\b(miss|below|weak|down\b|contraction|revised.*down\b)/i], category: 'gdp', value: 'miss', impact: 'high' },
  { patterns: [/\beconomic (?:growth|expansion)\b.{0,30}\b(accelerat\w*|beat\w*|strong\w*|pick(?:s|ed)? up|rebound\w*|surg\w*)\b/i], category: 'gdp', value: 'beat', impact: 'medium' },
  { patterns: [/\beconomic\b.{0,40}\b(slow|contraction|weak|recession)/i], category: 'gdp', value: 'miss', impact: 'medium' },
  { patterns: [/\brecession\b(?!.{0,30}\b(ease|eases|easing|fade|fades|fading|recede|recedes|averted|avoid))/i], category: 'gdp', value: 'miss', impact: 'high' },

  // ── PMI ──
  { patterns: [/\bpmi\b.{0,40}\b(beat|above|expansion|strong|rise|up\b)/i], category: 'pmi', value: 'beat', impact: 'medium' },
  { patterns: [/\bpmi\b.{0,40}\b(miss|below|contraction|weak|fall|drop)/i], category: 'pmi', value: 'miss', impact: 'medium' },
  { patterns: [/\bmanufacturing\b.{0,40}\b(expansion|strong|grow)/i], category: 'pmi', value: 'beat', impact: 'medium' },
  { patterns: [/\bmanufacturing\b.{0,40}\b(contraction|weak|slow)/i], category: 'pmi', value: 'miss', impact: 'medium' },
  { patterns: [/\bservices\b.{0,40}\b(pmi|sector)\b.{0,40}\b(expansion|strong|grow)/i], category: 'pmi', value: 'beat', impact: 'medium' },
  { patterns: [/\bservices\b.{0,40}\b(pmi|sector)\b.{0,40}\b(contraction|weak|slow)/i], category: 'pmi', value: 'miss', impact: 'medium' },

  // ── Retail Sales ──
  { patterns: [/\bretail sales\b.{0,40}\b(beat|up\b|rise|strong|surge)/i], category: 'retail_sales', value: 'beat', impact: 'medium' },
  { patterns: [/\bretail sales\b.{0,40}\b(miss|down\b|fall|weak|drop)/i], category: 'retail_sales', value: 'miss', impact: 'medium' },
  { patterns: [/\bconsumer\b.*\bspend.{0,40}\b(up\b|rise|strong)/i], category: 'retail_sales', value: 'beat', impact: 'low' },
  { patterns: [/\bconsumer\b.*\bspend.{0,40}\b(down\b|fall|weak)/i], category: 'retail_sales', value: 'miss', impact: 'low' },

  // ── Risk Sentiment ──
  { patterns: [/\bsafe.?haven (demand|flows?|bid|buying)|\brisk.?off\b|\bturmoil\b|\bcrisis\b|\bpanic\b/i], category: 'risk_sentiment', value: 'risk_off', impact: 'high' },
  { patterns: [/\brisk.?on\b|\beuphoria\b/i], category: 'risk_sentiment', value: 'risk_on', impact: 'high' },
  { patterns: [/\bmarkets?\s+(?:(?:are|were|have|has|sharply|mostly|broadly)\s+)*(fear|fall|drop|plunge|sell.?off|crash|retreat|decline)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'high' },
  { patterns: [/\bmarkets?\b.{0,40}\b(rally|surge|climb|optimism|rebound|gains|advance|rise)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\bstocks?\s+(?:(?:are|were|have|has|sharply|mostly|broadly)\s+)*(fall|drop|plunge|sell.?off|decline|retreat)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'high' },
  { patterns: [/\b(stocks|markets|equities)\s+(?:(?:extend|continue)\s+(?:their\s+)?)?(recover\w*|rebound\w*)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\bstocks?\b.{0,40}\b(rally|surge|climb|gain|rise|advance)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\b(equities|shares)\s+(?:(?:are|were|have|has|sharply|mostly|broadly)\s+)*(fall|drop|plunge|decline)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'medium' },
  { patterns: [/\b(equities|shares)\b.{0,40}\b(rally|surge|gain|rise)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\bwall.?street\b.{0,40}\b(lower|fall|drop|decline)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'high' },
  { patterns: [/\bwall.?street\b.{0,40}\b(higher|rise|rally|gain)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'high' },
  { patterns: [/\btrade\b.{0,40}\b(war|tension|escalat)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'high' },
  { patterns: [/\btrade\b.{0,40}\b(deal|truce|agreement)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },

  // ── Dollar Strength (additional generic patterns) ──
  { patterns: [/\b(usd|dollar)\b.{0,40}\b(pressure|retreat|slip|soft|ease)/i], category: 'dollar_strength', value: 'weak', impact: 'medium' },
  { patterns: [/\b(usd|dollar)\b.{0,40}\b(strength|support|firm|gain|climb)/i], category: 'dollar_strength', value: 'strong', impact: 'medium' },
  { patterns: [/\b(forex|currency)\b.{0,40}\b(dollar|usd)\b.{0,40}\b(weak|lower|soft)/i], category: 'dollar_strength', value: 'weak', impact: 'medium' },
  { patterns: [/\b(forex|currency)\b.{0,40}\b(dollar|usd)\b.{0,40}\b(strong|higher|firm)/i], category: 'dollar_strength', value: 'strong', impact: 'medium' },

  // ── Yields (additional) ──
  { patterns: [/\b(treasuries|bonds)\b.{0,40}\b(sell.?off|yield.*up\b)/i], category: 'yields', value: 'rising', impact: 'medium' },
  { patterns: [/\b(treasuries|bonds)\b.{0,40}\b(rally|yield.*down\b)/i], category: 'yields', value: 'falling', impact: 'medium' },
  { patterns: [/\byield\b.{0,40}\b(curve|spread)\b.{0,40}\b(steepen|widen)/i], category: 'yields', value: 'rising', impact: 'low' },
  { patterns: [/\byield\b.{0,40}\b(curve|spread)\b.{0,40}\b(flatten|narrow)/i], category: 'yields', value: 'falling', impact: 'low' },

  // ── Geopolitical ──
  { patterns: [/\bgeopolitical\b.{0,40}\b(tension|risk|escalat|conflict|war)/i], category: 'geopolitical', value: 'tension', impact: 'high' },
  { patterns: [/\bsanction.{0,40}\b(new|escalat|tighten)/i], category: 'geopolitical', value: 'tension', impact: 'medium' },
  { patterns: [/\bsanction.{0,40}\b(ease|lift|remove)/i], category: 'geopolitical', value: 'easing', impact: 'medium' },
  // A peace deal that is fading, stalled or out of reach is not easing.
  { patterns: [/(?<!\b(?:no|without|lack of|fading|doubts? (?:over|about)|far from)\b.{0,60})\b(ceasefire|truce|peace)\b.{0,40}\b(deal|agreement)(?!.{0,40}\b(?:fad\w*|collaps\w*|stall\w*|fail\w*|falter\w*|break(?:s|ing)? down|broke down|reject\w*|in doubt|dim\w*|unlikely))/i], category: 'geopolitical', value: 'easing', impact: 'medium' },
  { patterns: [/\b(ceasefire|truce|peace)\b.{0,40}\b(deal|agreement|talks|hopes?)\b.{0,30}\b(fad\w*|collaps\w*|stall\w*|fail\w*|falter\w*|break(?:s|ing)? down|broke down)/i], category: 'geopolitical', value: 'tension', impact: 'medium' },

  // ── Dollar Strength ──
  { patterns: [/\bdollar\b.{0,40}\b(surge|rally|strength|climb|up\b|bullish)/i], category: 'dollar_strength', value: 'strong', impact: 'medium' },
  { patterns: [/\bdollar\b.{0,40}\b(weak|slide|fall|drop|down\b|retreat|tumble)/i], category: 'dollar_strength', value: 'weak', impact: 'medium' },
  { patterns: [/\b(dxy|usd index)\b.{0,40}\b(up\b|high|rise|surge)/i], category: 'dollar_strength', value: 'strong', impact: 'medium' },
  { patterns: [/\b(dxy|usd index)\b.{0,40}\b(down\b|low|fall|drop)/i], category: 'dollar_strength', value: 'weak', impact: 'medium' },
  { patterns: [/\bgreenback\b.{0,40}\b(strong|surge|rally|climb)/i], category: 'dollar_strength', value: 'strong', impact: 'medium' },
  { patterns: [/\bgreenback\b.{0,40}\b(weak|slide|fall|drop)/i], category: 'dollar_strength', value: 'weak', impact: 'medium' },

  // ── Yields ──
  { patterns: [/\byields?\b.{0,40}\b(surge|spike|rise|climb|up\b|jump)/i], category: 'yields', value: 'rising', impact: 'medium' },
  { patterns: [/\byields?\b.{0,40}\b(fall|drop|slide|down\b|plunge|tumble)/i], category: 'yields', value: 'falling', impact: 'medium' },
  { patterns: [/\btreasury\b.{0,40}\b(yield|rate)s?\b.{0,40}\b(up\b|rise|high|climb)/i], category: 'yields', value: 'rising', impact: 'medium' },
  { patterns: [/\btreasury\b.{0,40}\b(yield|rate)s?\b.{0,40}\b(down\b|fall|drop|low)/i], category: 'yields', value: 'falling', impact: 'medium' },
  { patterns: [/\bbonds?\b.{0,40}\b(sell.?off|yield.*up\b|rate.*rise)/i], category: 'yields', value: 'rising', impact: 'medium' },
  { patterns: [/\bbonds?\b.{0,40}\b(rally|yield.*down\b|rate.*fall)/i], category: 'yields', value: 'falling', impact: 'medium' },
  { patterns: [/\b10.?year\b.{0,40}\b(rise|up\b|climb|jump)/i], category: 'yields', value: 'rising', impact: 'medium' },
  { patterns: [/\b10.?year\b.{0,40}\b(fall|drop|down\b|slide)/i], category: 'yields', value: 'falling', impact: 'medium' },

  // ── Crypto Regulation ──
  // Price moves are deliberately absent: a falling coin is not a regulatory event.
  // Crypto actions are resolved by cryptoPolicySignals, including denial/negation.

  // ── Nasdaq / Tech specific ──
  { patterns: [/\b(nasdaq|tech stock|technology)\b.{0,40}\b(rally|surge|climb|gain|rise)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\b(nasdaq|tech stock|technology)\b.{0,40}\b(fall|drop|decline|retreat|plunge)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'medium' },
  { patterns: [/\b(dow|djia)\b.{0,40}\b(rally|surge|climb|gain|rise)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/\b(dow|djia)\b.{0,40}\b(fall|drop|decline|retreat|plunge)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'medium' },
  { patterns: [/(s&p|\bsp500\b|\b(?:stock|equity) (?:market )?index\b|\bnasdaq\b|\bdow jones\b).{0,40}\b(record|high|rall(?:y|ies)|gain|rise)/i], category: 'risk_sentiment', value: 'risk_on', impact: 'medium' },
  { patterns: [/(s&p|\bsp500\b|\b(?:stock|equity) (?:market )?index\b|\bnasdaq\b|\bdow jones\b).{0,40}\b(fall|drop|decline|retreat|plunge)/i], category: 'risk_sentiment', value: 'risk_off', impact: 'medium' },

  // ── Earnings ──
  { patterns: [/\bearnings\b.{0,40}\b(beat|surge|above|record|strong|positive)/i], category: 'earnings', value: 'positive', impact: 'high' },
  { patterns: [/\bearnings\b.{0,40}\b(miss|below|weak|disappoint|negative)/i], category: 'earnings', value: 'negative', impact: 'high' },
  { patterns: [/\bprofits?\b.{0,40}\b(beat|surge|above|record|rise)/i], category: 'earnings', value: 'positive', impact: 'medium' },
  { patterns: [/\bprofits?\b.{0,40}\b(miss|fall|below|decline|drop)/i], category: 'earnings', value: 'negative', impact: 'medium' },
  { patterns: [/\btech\b.{0,40}\b(earnings|profit|revenue)\b.{0,40}\b(beat|surge|record)/i], category: 'earnings', value: 'positive', impact: 'high' },
  { patterns: [/\btech\b.{0,40}\b(earnings|profit|revenue)\b.{0,40}\b(miss|decline|drop)/i], category: 'earnings', value: 'negative', impact: 'high' },
  { patterns: [/\b(apple|google|microsoft|amazon|meta|nvidia)\b.{0,40}\b(earnings|profit|revenue)\b.{0,40}\b(beat|surge|growth)/i], category: 'earnings', value: 'positive', impact: 'high' },
  { patterns: [/\b(apple|google|microsoft|amazon|meta|nvidia)\b.{0,40}\b(earnings|profit|revenue|results|guidance)\b.{0,40}\b(miss|weak|decline|drop)/i], category: 'earnings', value: 'negative', impact: 'high' },
];

/**
 * v8 rules for how desks actually write data headlines: the adjective comes first ("after hot
 * CPI", "soft UK flash PMIs") or the verb is a stronger one than the v7 list ("PMI sinks",
 * "GDP growth slows"). Measured against the labelled headline set before adoption.
 */
const V8_RULES: (Rule & { adjectiveFirst?: true })[] = [
  { patterns: [/\b(hot|hotter|sticky|stickier|firm(?:er)?|strong(?:er)?)(?:[- ]than[- ]expected)?\s+(?:(?:core|headline|us|u\.s\.)\s+)?(cpi|ppi|pce|inflation)\b/i], category: 'inflation', value: 'high', impact: 'high', adjectiveFirst: true },
  { patterns: [/\b(soft|softer|cool|cooler|tame|tamer|benign|weak(?:er)?)(?:[- ]than[- ]expected)?\s+(?:(?:core|headline|us|u\.s\.)\s+)?(cpi|ppi|pce|inflation)\b/i], category: 'inflation', value: 'low', impact: 'high', adjectiveFirst: true },
  { patterns: [/\b(hot|strong(?:er)?|robust|solid|blowout|upbeat)(?:[- ]than[- ]expected)?\s+(?:(?:us|u\.s\.)\s+)?(jobs|payrolls?|nfp|employment|labou?r[- ]market)\b/i], category: 'employment', value: 'strong', impact: 'high' },
  { patterns: [/\b(weak(?:er)?|soft(?:er)?|disappointing|downbeat|cool(?:ing)?)(?:[- ]than[- ]expected)?\s+(?:(?:us|u\.s\.)\s+)?(jobs|payrolls?|nfp|employment|labou?r[- ]market)\b/i], category: 'employment', value: 'weak', impact: 'high' },
  { patterns: [/\bgdp\b(?:\s+growth)?\s+(slow(?:s|ed|ing)?|contract(?:s|ed|ing)?|shr[iu]nks?|shrank|stall(?:s|ed)?)\b/i], category: 'gdp', value: 'miss', impact: 'high' },
  { patterns: [/\bgdp\b(?:\s+growth)?\s+(accelerat\w*|expand(?:s|ed)?|pick(?:s|ed)? up|rebound\w*)\b/i], category: 'gdp', value: 'beat', impact: 'high' },
  { patterns: [/\bpmis?\b.{0,40}\b(sinks?|sank|slump\w*|shr[iu]nks?|shrank|plunge\w*|tumbl\w*)\b/i], category: 'pmi', value: 'miss', impact: 'medium' },
  { patterns: [/\bpmis?\b.{0,40}\b(expands?|expanded|accelerat\w*|jump(?:s|ed)?|surg\w*)\b(?!.{0,25}\bslow)/i], category: 'pmi', value: 'beat', impact: 'medium' },
  { patterns: [/\b(soft(?:er)?|weak(?:er)?|disappointing|downbeat)\s+(?:[\w.]+\s+){0,3}pmis?\b/i], category: 'pmi', value: 'miss', impact: 'medium' },
  { patterns: [/\b(strong(?:er)?|upbeat|robust|solid)\s+(?:[\w.]+\s+){0,3}pmis?\b/i], category: 'pmi', value: 'beat', impact: 'medium' },
  { patterns: [/\b(activity|pmi|business)\s+(?:data|figures|surveys?|readings?)\s+(?:fail(?:s|ed)? to impress|disappoint\w*)/i], category: 'pmi', value: 'miss', impact: 'medium' },
  { patterns: [/\bretail (?:sales|volumes?|spending)\b.{0,40}\b(jump(?:s|ed)?|surg\w*|soar\w*|climb\w*|beat\w*|ris(?:e|es|ing)|rose)\b/i], category: 'retail_sales', value: 'beat', impact: 'medium' },
  { patterns: [/\bretail (?:sales|volumes?|spending)\b.{0,40}\b(slump\w*|plung\w*|tumbl\w*|fall(?:s|ing)?|fell|drop\w*|declin\w*|miss\w*)\b/i], category: 'retail_sales', value: 'miss', impact: 'medium' },
];

/** Denials stated next to a data claim ("CPI did not rise", "no recession"). */
const DATA_NEGATION = /\b(no|not|never|unlikely|without|barely|hardly)\b|n['’]t\b/i;
const DATA_NEGATION_WINDOW = 30;
/** Hedged claims ("could", "might", "if"); the modal "may" is handled by `speculative`. */
const DATA_SPECULATION = /\b(could|might|would|whether|if)\b/i;
const MONTH_PREPOSITION = /\b(?:in|since|of|during|through|for|until|last|this|next|early|late|mid|from|to|the)\s+$/i;
const DATA_NOUN_AFTER = /^\s+(?:cpi|ppi|pce|inflation|payrolls?|jobs?|nfp|employment|unemployment|jobless|claims|wages?|earnings|retail|sales|gdp|growth|pmis?|data|figures?|reading|print|report|release|trade|output|production)\b/i;

/**
 * True when the clause hedges. "May" the month is not speculation: after a date word ("in May",
 * "since May"), capitalized mid-sentence, or leading a figure, a name or a data noun ("May CPI").
 */
function speculative(clause: string): boolean {
  if (DATA_SPECULATION.test(clause)) return true;
  for (const match of clause.matchAll(/\bmay\b/gi)) {
    const before = clause.slice(0, match.index), after = clause.slice(match.index + 3);
    if (MONTH_PREPOSITION.test(before)) continue;
    if (match[0][0] === 'M') {
      const leading = /^\s*$/.test(before);
      if (!leading || /^\s+(?:\d|[A-Z])/.test(after) || DATA_NOUN_AFTER.test(after)) continue;
    }
    return true;
  }
  return false;
}
const DATA_CLAUSE_BREAK = /[.!?;](?:\s+|$)|\n|\s(?:but|however|whereas|while)\s/gi;
const SENTENCE_BREAK = /[.!?](?:\s+|$)|\n/g;
/**
 * "U.S.", "U.K.", "E.U." end in a period but do not end a clause; mask them, keeping offsets.
 * Trade-off: a sentence that really ends in "U.S." merges with the next one, so a hedge or analyst
 * credit there also suppresses this claim. That errs toward no signal, never toward a false one.
 */
const ABBREVIATION = /\b(?:[a-z]\.){2,}/gi;
const maskAbbreviations = (text: string) => text.replace(ABBREVIATION, abbr => abbr.replace(/\./g, '\u2024'));

/**
 * v8: a data, yield, earnings or geopolitical claim that is denied, hedged, or credited to an
 * analyst is not a reported fact. Policy categories already had these guards in v7.
 */
function unassertedClaim(text: string, match: RegExpExecArray): boolean {
  const scan = maskAbbreviations(text);
  let start = 0, end = text.length;
  for (const brk of scan.matchAll(DATA_CLAUSE_BREAK)) {
    if (brk.index + brk[0].length <= match.index) start = brk.index + brk[0].length;
    else if (brk.index >= match.index + match[0].length) { end = brk.index; break; }
  }
  const clause = text.slice(start, end);
  const lead = text.slice(Math.max(start, match.index - DATA_NEGATION_WINDOW), match.index + match[0].length);
  let sentenceStart = 0;
  for (const brk of scan.slice(0, end).matchAll(SENTENCE_BREAK)) sentenceStart = brk.index + brk[0].length;
  const sentence = text.slice(sentenceStart, end);
  // isAnalystView splits on periods itself (and is shared with v7), so give it "US" rather than "U.S.".
  const unabbreviated = sentence.replace(ABBREVIATION, abbr => abbr.replace(/\./g, ''));
  return DATA_NEGATION.test(lead) || speculative(clause) || isAnalystView(unabbreviated);
}

function isNegatedPolicyMove(text: string, match: RegExpExecArray): boolean {
  const start = Math.max(0, match.index - NEGATION_WINDOW);
  return POLICY_NEGATION.test(text.slice(start, match.index + match[0].length + NEGATION_WINDOW));
}

// These are narratives, including reported moves, rather than measured price observations.
// Match the named subject's clause so "USD/JPY falls as stocks rally" keeps its sign.
const ASSET_SUBJECTS: [AssetSymbol, string][] = [
  ['EURUSD', 'eur\\s*[/\\-]?\\s*usd|euro[- ]dollar'],
  ['USDCHF', 'usd\\s*[/\\-]?\\s*chf|dollar[- ]franc'],
  ['AUDUSD', 'aud\\s*[/\\-]?\\s*usd|aussie'],
  ['USDCAD', 'usd\\s*[/\\-]?\\s*cad'],
  ['NZDUSD', 'nzd\\s*[/\\-]?\\s*usd|kiwi'],
  // "S&P Global" and "S&P PMI" name the data provider, not the index.
  ['US500', 's&p(?!\\s*(?:global|purchasing|pmi|ratings?)\\b)(?:[ -]?500)?|sp500|us500|spy'],
  ['USDJPY', 'usd\\s*[/\\-]?\\s*jpy|dollar[- ]yen'],
  ['GBPUSD', 'gbp\\s*[/\\-]?\\s*usd|pound[- ]dollar|sterling|cable'],
  ['XAUUSD', 'xau\\s*[/\\-]?\\s*usd|gold'],
  ['BTCUSD', 'btc(?:\\s*[/\\-]?\\s*usd)?|bitcoin'],
  ['US100', 'nasdaq(?:[ -]?100)?|us100|nas100|ustec|qqq'],
  ['DJ30', 'dow(?: jones(?:[ -]30)?)?|djia|dj30|us30|ws30|dia'],
];
// "firm" alone is usually a company ("treasury firm"), so only its verb forms count.
const UP = /\b(rall(?:y|ies|ied|ying)|ris(?:e|es|ing)|rose|climb\w*|surge\w*|gain\w*|advanc\w*|bullish|higher|up|strengthen\w*|rebound\w*|recover\w*|firm(?:ed|ing|er)|firms? up|soar\w*|jump\w*|leap\w*)\b/i;
const DOWN = /\b(fall\w*|fell|drop\w*|slid\w*|slip\w*|plung\w*|declin\w*|bearish|lower|down|weaken\w*|retreat\w*|slump\w*|soften\w*|tumbl\w*|sink\w*|sank|sell[ -]?off|sell[ -]?offs)\b/i;
const CLAUSE_BREAK = /[.!?;:,]|\b(?:as|amid|while|after|because|but|ahead|despite|due|on|and|with)\b/i;
const isAsserted = (clause: string) => !/\b(not|no|never|fails?|failed|unlikely|may|might|could|if|whether)\b/i.test(clause);
const COORDINATED_SUBJECTS = new RegExp(`^(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)(?:${ASSET_SUBJECTS.map(([, subject]) => subject).join('|')})\\b)+`, 'i');

function narrativeMatches(text: string, subject: string): { clause: string; index: number }[] {
  // Do not consume the tail: a second named subject needs its own clause.
  const pattern = new RegExp(`\\b(?:${subject})\\b`, 'gi');
  return [...text.matchAll(pattern)].flatMap(match => {
    const prefix = text.slice(0, match.index);
    if (/\b(?:anxiety|fears?|concerns?|worries|volatility|demand)\s+(?:in|about|over|for)\s+(?:(?:the|U\.S\.|US)\s+)*$/i.test(prefix)) return [];
    if (/\b(?:if|whether|could|may|might)\s+(?:the\s+)?$/i.test(prefix)) return [];
    const tail = text.slice(match.index + match[0].length).replace(COORDINATED_SUBJECTS, '');
    if (/^[- ](?:listed|miners?|mining|producers?|company|companies|demand|etfs?)\b/i.test(tail)) return [];
    return [{ clause: tail.split(CLAUSE_BREAK)[0].slice(0, 90), index: match.index }];
  });
}

function narrativeClauses(text: string, subject: string): string[] {
  return narrativeMatches(text, subject).map(match => match.clause);
}

const EXPECTATION_REVERSAL = /\b(kill(?:s|ed|ing)?|remov\w*|price[sd]? out|pricing out|scrap\w*|abandon\w*|unwind\w*|par(?:e|es|ed|ing)(?: back)?|slash\w*|wip(?:e|es|ed|ing) out|eras(?:e|es|ed|ing)|dash(?:es|ed|ing)?|block\w*)\b/i;
const SPECULATIVE = /\b(could|may|might|would)\b/i;

/**
 * Words just before a central bank's name can reverse the move after it:
 * "kills Fed hike bets" is a dovish repricing, and "could block Fed hikes" is speculation.
 */
export function expectationShift(windowBeforeBank: string): 'reverse' | 'speculative' | null {
  if (SPECULATIVE.test(windowBeforeBank)) return 'speculative';
  return EXPECTATION_REVERSAL.test(windowBeforeBank) ? 'reverse' : null;
}

/** The same sentence before `index`, cut after its last clause break, at most 60 characters. */
function windowBefore(text: string, index: number): string {
  const sentence = text.slice(0, index).split(/[.!?](?:\s+|$)|\n/).at(-1) ?? '';
  const breaks = [...sentence.matchAll(new RegExp(CLAUSE_BREAK.source, 'gi'))];
  const last = breaks.at(-1);
  const clause = last ? sentence.slice(last.index + last[0].length) : sentence;
  return clause.slice(-60);
}

/** A forecast or old policy reference cannot lend its direction to another sentence. */
function policySentences(text: string): string[] {
  return text.split(/[.!?;](?:\s+|$)|\n|\s+(?:while|whereas|however|but)\s+/i).filter(Boolean);
}

const POLICY_HEADLINE = /\b(rates?|hikes?|hiking|cuts?|cutting|tighten\w*|eas(?:e|ing)|hawkish|dovish|taper\w*|policy|policymakers?|central banks?|fomc)\b/i;
const BACKGROUND_POLICY_HEADLINE = /\b(?:amid|on|despite|following)\s+(?:(?:a|an|the)\s+)?(?:(?:hawkish|dovish)\s+(?:fed|federal reserve|fomc|boe|bank of england|boj|bank of japan)|(?:fed|federal reserve|fomc|boe|bank of england|boj|bank of japan)\s+(?:hawkish|dovish))\b/i;

/**
 * Sentences that may carry policy tone. When the headline is about something else
 * (a Solana rebound or ETF comparison), a central bank in the body is background
 * ("driven by Fed tightening"), not news, so only the headline's own sentences count.
 */
function policyContextSentences(text: string): string[] {
  const headline = text.split(/[.!?](?:\s+|$)|\n/)[0];
  const sentences = policySentences(text);
  return POLICY_HEADLINE.test(headline) && !BACKGROUND_POLICY_HEADLINE.test(headline)
    ? sentences
    : sentences.filter(sentence => headline.includes(sentence.trim()));
}

function unassertedPolicyContext(before: string, clause: string): boolean {
  const context = `${before} ${clause}`;
  return /\b(could|may|might|would|whether|if|possible|potential|possibility)\b/i.test(context)
    || /\b(expect(?:s|ed|ing)?|forecasts?|predicts?|projects?)\b/i.test(before)
    || /\b(last (?:week|month|year)|yesterday|earlier this (?:week|month|year))\b/i.test(context);
}

function clauseDirection(clause: string): 'bullish' | 'bearish' | null {
  if (!isAsserted(clause)) return null;
  // Relative underperformance does not state that the named asset rose or fell.
  if (/^\s*(?:sits? out|sat out|trails?|lags?|miss(?:es|ed)?|ignores?)\b/i.test(clause)) return null;
  // 'Recovery from yesterday's sell-off' describes recovery, not a new sell-off.
  const current = clause.split(/\bfrom\b/i)[0];
  // "Reverses its earlier gains" is a fall; "erases losses" is a rise.
  const unwound = /\b(?:revers\w*|eras\w*|par(?:e|es|ed|ing)|trims?|trimmed|gives? up|gave up|surrender\w*|wip(?:e|es|ed|ing) out)\b.{0,30}\b(gains?|advance|rally|losses|declines?|drop|sell[ -]?off)\b/i.exec(current);
  if (unwound) return /^(?:gains?|advance|rally)$/i.test(unwound[1]) ? 'bearish' : 'bullish';
  const up = UP.test(current), down = DOWN.test(current);
  return up === down ? null : up ? 'bullish' : 'bearish';
}

function withoutCurrencyPairs(text: string): string {
  return text.replace(/\b[a-z]{3}\s*[/\-]\s*[a-z]{3}\b|\b(?:usd|eur|gbp|jpy|aud|nzd|cad|chf|xau|btc){2}\b|\b(?:pound[- ]dollar|dollar[- ]yen)\b/gi, 'PAIR');
}

function classifyNarratives(text: string, v8 = false, v9 = false): SentimentResult[] {
  const results: SentimentResult[] = [];
  const add = (category: EventCategory, value: string, symbol?: AssetSymbol, impact: EventImpact = 'medium') => {
    if (results.some(row => row.category === category && row.value === value && row.symbol === symbol)) return;
    results.push({ category, value, symbol, impact, title: text.length > 80 ? text.slice(0, 77) + '...' : text, description: text });
  };
  // v9: foreign S&P-branded benchmarks (S&P/ASX, S&P/TSX) are not the US S&P 500.
  const narrativeText = v9 ? text.replace(/\bs&p\s*\/\s*(?:asx|tsx|nzx|bmv|bse|merval|ipsa)\b/gi, 'FOREIGN_INDEX') : text;
  for (const [symbol, subject] of ASSET_SUBJECTS) {
    // "Bitcoin rebounds after a brutal Nasdaq sell-off": the earlier move is background, not a new call.
    const background = narrativeMatches(narrativeText, subject).filter(({ index }) =>
      /\b(?:after|following)\s+(?:(?:a|an|the|last week[’']?s|this week[’']?s|yesterday[’']?s|brutal|sharp|heavy|steep|big|recent|historic)\s+)*$/i.test(narrativeText.slice(0, index)));
    for (const clause of narrativeClauses(narrativeText, subject).filter(clause => !background.some(row => row.clause === clause))) {
      const direction = clauseDirection(clause);
      if (direction) {
        add('asset_sentiment', direction, symbol);
        if (symbol === 'US100' || symbol === 'DJ30' || symbol === 'US500') add('risk_sentiment', direction === 'bullish' ? 'risk_on' : 'risk_off', symbol);
      }
    }
  }
  const currencyText = withoutCurrencyPairs(text)
    .replace(/\b(?:australian|aussie|canadian|new zealand|kiwi|singapore(?:an)?|hong kong|(?:new )?taiwan(?:ese)?|aud|cad|nzd|sgd|hkd|twd)\s+dollars?\b/gi, 'FOREIGN_CURRENCY');
  for (const clause of narrativeClauses(currencyText, 'yen|jpy')) {
    const direction = clauseDirection(clause);
    if (direction) add('yen_strength', direction === 'bullish' ? 'strong' : 'weak', 'USDJPY');
  }
  for (const clause of narrativeClauses(currencyText, 'dollar(?: index)?|usd(?: index)?|dxy|greenback')) {
    const direction = clauseDirection(clause);
    if (direction) add('dollar_strength', direction === 'bullish' ? 'strong' : 'weak');
  }
  const firstSentence = text.split(/[.!?](?:\s+|$)|\n/)[0];
  const mixedPreBell = /\bpre[- ]?(?:bell|market)\b/i.test(firstSentence)
    && (/\b(?:stock|equity|us|u\.s\.)\s+futures\s+(?:(?:are|were|trade|trading)\s+)?mixed\b/i.test(firstSentence)
      || (/\bexchange[- ]traded funds\b/i.test(firstSentence)
        && !/\b(?:stock|equity|us|u\.s\.)\s+futures\s+(?:(?:are|were|trade|trading)\s+)?(?:higher|lower|up|down|ris\w*|fall\w*|drop\w*|plung\w*|rall\w*|surg\w*|tumbl\w*|slid\w*|slip\w*)/i.test(firstSentence)));
  const broadPreBellShock = /\b(?:wall[ -](?:street|st)|(?:us|u\.s\.|global)\s+(?:stocks|equities|markets|shares)|(?<!\b(?:chip|tech|bank|energy|oil|mining|gold|retail|auto|pharma|biotech|semiconductor|airline|travel|crypto|meme|penny|china|chinese|european|asian|defense|software|cloud|ai)\s+)stocks)\s+(?:(?:are|were)\s+)?(?:plung\w*|tumbl\w*|crash\w*|sell[ -]?off|slump\w*|rout\w*|surg\w*|soar\w*|rall\w*)\b/i.test(firstSentence);
  if (!mixedPreBell || broadPreBellShock) {
    for (const clause of narrativeClauses(text, '(?:stock|equity) (?:market )?index|(?:stock|equity|US) futures|stock markets?|markets|stocks|equities|wall[ -](?:street|st)|(?:global|US) shares')) {
      const direction = clauseDirection(clause);
      if (direction) add('risk_sentiment', direction === 'bullish' ? 'risk_on' : 'risk_off');
    }
  }
  for (const clause of text.split(CLAUSE_BREAK)) {
    if (!isAsserted(clause)) continue;
    // "During Friday's risk-off session" describes an earlier session, not today's mood.
    if (/\b(?:yesterday|last (?:week|session|month)|(?:mon|tues|wednes|thurs|fri|satur|sun)day[’']s)\b/i.test(clause)) continue;
    if (/\b(risk[ -]?off|safe[ -]?haven|turmoil|crisis|fear|panic)\b/i.test(clause)) add('risk_sentiment', 'risk_off');
    if (/\b(risk[ -]?on|optimism|euphoria)\b/i.test(clause)) add('risk_sentiment', 'risk_on');
  }
  for (const clause of narrativeClauses(text, 'trade')) {
    if (!isAsserted(clause)) continue;
    if (/\b(war|tensions?|escalat\w*)\b/i.test(clause)) add('risk_sentiment', 'risk_off', undefined, 'high');
    if (/\b(deal|truce|agreement)\b/i.test(clause)) add('risk_sentiment', 'risk_on');
  }
  const policyText = text.replace(/\b(hawkish|dovish)\s+(fed|federal reserve|fomc|boe|bank of england|boj|bank of japan)\b/gi, '$2 $1');
  const banks: [EventCategory, string, AssetSymbol?][] = [
    ['fed_tone', 'fed|federal reserve|fomc'],
    ['boe_tone', 'boe|bank of england'],
    ['boj_tone', BOJ_NAMES],
    ['ecb_tone', 'ecb|european central bank'],
    ['snb_tone', 'snb|swiss national bank'],
    ['rba_tone', 'rba|reserve bank of australia'],
    ['boc_tone', 'boc|bank of canada'],
    ['rbnz_tone', 'rbnz|reserve bank of new zealand'],
  ];
  // Someone urging the Fed to act describes their wish, not Fed policy.
  for (const sentence of policyContextSentences(policyText)) {
    const advocacy = /\b(urges?|urging|calls? on|press(?:es)?|pressures?|wants?)\b[^.]{0,20}\b(fed|federal reserve)\b/i.test(sentence);
    for (const [category, subject, symbol] of banks) {
      if (isAnalystView(sentence) || (category === 'fed_tone' && advocacy)) continue;
      for (const { clause, index } of narrativeMatches(sentence, subject)) {
        const noHurry = /\bin no (?:hurry|rush|urgency) to\b/i.test(clause);
        const clauseForAssertion = noHurry ? clause.replace(/\bin no (?:hurry|rush|urgency) to\b/i, 'delays') : clause;
        if (!isAsserted(clauseForAssertion)) continue;
        const before = sentence.slice(0, index);
        if (unassertedPolicyContext(before, clause)) continue;
        if (/\b(?:cut\w*|lower\w*|rais\w*|hik\w*)\b.{0,45}\b(?:forecasts?|projections?|estimates?|outlook)\b/i.test(clause)
          && !/\b(rates?|policy|borrowing costs?)\b/i.test(clause)) continue;
        let shift = expectationShift(windowBefore(sentence, index));
        if (shift === 'speculative') continue;
        if (!shift && /\b(bets?|expectations?|odds)\b/i.test(`${before} ${clause}`)
          && (/\b(ebb\w*|fad\w*|declin\w*|fall\w*|drop\w*)\b/i.test(clause)
            // v8: "bets on a hawkish Fed lose momentum" is the same repricing.
            || (v8 && /\blos(?:e|es|ing|t) (?:momentum|steam|traction)\b/i.test(clause)))) shift = 'reverse';
        if (POLICY_NEGATION.test(before.slice(-30)) && shift !== 'reverse') continue;
        // Background prepositional references ("amid hawkish Fed outlook", "as hawkish Fed rattles stocks")
        // describe market context rather than a new central-bank action or repricing ("bets on a hawkish Fed").
        const backgroundPrep = /\b(?:amid|as|on|despite|after|following)\s+(?:(?:a|an|the)\s+)?$/i.test(before)
          && !/\b(?:bets?|expectations?|odds)\s+on\s+(?:(?:a|an|the)\s+)?$/i.test(before);
        const activePolicyVerb = /\b(signals?|signaled|signalled|delivers?|delivered|announces?|announced|cuts?|cutting|hikes?|hiking|rais\w*|lower\w*|turns?|turned|pivots?|pivoted|says?|said|warns?|warned|tighten(?:s|ed|ing)|eas(?:es|ed|ing)|taper(?:s|ed|ing)|delay\w*|postpon\w*|climb\w*|ris(?:e|es|ing)|rose|surg\w*|jump\w*)\b/i.test(clause);
        if (backgroundPrep && shift !== 'reverse' && !activePolicyVerb) continue;
        const reducedCut = /\b(?:fewer|less|smaller|slower)\s+(?:(?:\w+\s+){0,2})?(?:rate\s+)?(?:cuts?|easing)\b/i.test(clause);
        const dovish = !reducedCut && (/\b(dovish|cuts?|cutting|eas\w*)\b/i.test(clause) || /\blower\w*\s+(?:(?:benchmark|key|interest|cash|official cash|policy)\s+){0,2}(?:rates?|borrowing costs?)\b/i.test(clause));
        const hawkish = reducedCut || /\b(hawkish|hikes?|hiking|tight\w*|taper\w*)\b/i.test(clause) || /\brais\w*\s+(?:(?:benchmark|key|interest|cash|official cash|policy)\s+){0,2}(?:rates?|borrowing costs?)\b/i.test(clause);
        // A delayed move, or bets on a move being priced out, point the other way.
        const flipped = (/\b(delay\w*|postpon\w*)\b/i.test(clause) || noHurry) !== (shift === 'reverse');
        const impact: EventImpact = shift === 'reverse' ? 'medium' : 'high';
        if (dovish) add(category, flipped ? 'hawkish' : 'dovish', symbol, impact);
        if (hawkish) add(category, flipped ? 'dovish' : 'hawkish', symbol, impact);
      }
    }
  }
  return results;
}

/** Strip provider HTML markup and normalize whitespace. */
export function plainArticleText(value: string | undefined): string {
  return (value ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n').trim();
}

/**
 * Join a headline and its lead as separate sentences. Without the break, the
 * subject that ends a headline borrows the verb that opens the article body.
 */
export function articleText(headline: string | undefined, body: string | undefined, maxBody = Infinity): string {
  // Some providers send HTML summaries; markup words must never become signals.
  const title = plainArticleText(headline);
  const lead = plainArticleText(body).slice(0, maxBody);
  if (!title || !lead) return title || lead;
  return `${title}${/[.!?]$/.test(title) ? '' : '.'} ${lead}`;
}

const RELEASE_VERSUS = /^(?<name>.*?)\s(?<actual>-?\d+(?:\.\d+)?)[%kmb]?\s*(?:vs\.?|versus)\s*(?<estimate>-?\d+(?:\.\d+)?)[%kmb]?\s*(?:expected|exp\.?|est\.?|forecast|consensus)/i;
// "Better" or "stronger" are left out: for unemployment a better print is a lower number.
const RELEASE_DIRECTION = /^(?<name>.*?)\s(?:arrives?|comes? in|prints?)?\s*(?<dir>higher|above|lower|below) than (?:expected|forecast|estimates?)/i;

/**
 * "Germany manufacturing PMI 55.0 vs 54.0 expected" or "… arrives higher than expected":
 * a data release read against consensus, scored like a calendar surprise.
 */
/** Where the release figure sits in the headline, so v8 can check the claim is asserted. */
function releaseMatch(text: string): RegExpExecArray | null {
  const first = text.split(/[.!?](?:\s+|$)|\n/)[0];
  return RELEASE_VERSUS.exec(first) ?? RELEASE_DIRECTION.exec(first);
}

export function releaseHeadlineSignal(text: string): { category: EventCategory; value: string } | null {
  const first = text.split(/[.!?](?:\s+|$)|\n/)[0];
  const versus = RELEASE_VERSUS.exec(first)?.groups;
  if (versus) return classifyEconomicEvent(versus.name, Number(versus.actual), Number(versus.estimate));
  const direction = RELEASE_DIRECTION.exec(first)?.groups;
  if (!direction) return null;
  const higher = /^(higher|above)$/i.test(direction.dir);
  return classifyEconomicEvent(direction.name, higher ? 1 : 0, higher ? 0 : 1);
}

/**
 * A bank's or economist's forecast ("… – TD Securities", "economists expect three hikes")
 * is a view about a central bank, not the bank's policy, so it carries no policy tone.
 */
export function isAnalystView(text: string): boolean {
  const firstLine = text.split(/\n/)[0].split(/[.!?](?:\s+|$)/)[0];
  const credit = /\s[-–—]\s([A-Z][\w&'.]*(?:\s[A-Z][\w&'.]*){0,3})\s*$/.exec(firstLine)?.[1];
  // A news agency credit ("– Reuters") reports the news; a bank or broker credit is its own view.
  const agency = credit && /^(reuters(?:\.com)?|bloomberg|cnbc|ap|afp|dow jones|marketwatch|investing\.com|(?:the )?wall street journal|wsj|financial times|ft|yahoo finance|fxstreet|forexlive|investinglive|the new york times|fox business|barron['’]s|kitco|sky news|bbc)$/i.test(credit);
  return (!!credit && !agency)
    || /\b(economists?|strategists?|analysts?|research team)\b[^.]{0,80}\b(expects?|expected|sees?|forecasts?|predicts?|projects?)\b/i.test(text);
}

/** A roundup lists unrelated stories; one quoted line is not the article's signal. */
const ROUNDUP_TITLE = /\b(market news|news wrap|morning (?:wrap|briefing|call)|what are the main events|week ahead|live(?: blog| updates)?:|daily recap|top stories)\b/i;

/** "This article covers last week's fall, with figures at Friday's close": a look back, not today's news. */
const RECAP_ARTICLE = /\b(?:this|the) (?:article|story|piece|report|update) (?:covers|reviews|recaps|looks back at)\b|\bfigures (?:are )?(?:as of|at) (?:last )?\w+day[’']?s? close\b|\b(?:week|month) in review\b|\bweekly (?:recap|wrap(?:-up)?|review)\b/i;

/** Personal-finance advice headlines can quote market fear without reporting a market event. */
const PERSONAL_FINANCE_TITLE = /\b(?:medicaid (?:asset[- ]protection )?trusts?\b|(?<!\breal[- ])(?:estate|inheritance) plan(?:s|ning)?\b|retirement (?:advice\b|accounts?\b|savings\b(?! funds?\b))|(?:living|irrevocable|revocable) trusts?\b|401\(k\))/i;

function isSoftRecessionChatter(text: string, match: RegExpExecArray): boolean {
  const scan = maskAbbreviations(text);
  let start = 0, end = text.length;
  for (const brk of scan.matchAll(SENTENCE_BREAK)) {
    if (brk.index + brk[0].length <= match.index) start = brk.index + brk[0].length;
    else if (brk.index >= match.index + match[0].length) { end = brk.index; break; }
  }
  const sentence = text.slice(start, end);
  if (/\?\s*$/.test(sentence) || /^\s*(?:is|are|will|can|should|does|do)\b/i.test(sentence)) return true;
  if (V9_ASSERTED_RECESSION.test(sentence)) return false;
  if (speculative(sentence) || V9_SOFT_RECESSION_OPINION.test(sentence)) return true;
  if (/\brecession\b/i.test(match[0])) return true;
  return false;
}

export interface ClassifierOptions {
  guards: ForecastPolicy['classifierGuards'];
  noiseFilter?: boolean;
  v10NoiseFilter?: boolean;
  /** Optional full article title passed separately by ingestion adapters so multi-sentence titles are guarded intact. */
  title?: string;
}

/** Options for the live policy: v8 extends clause guards and data-headline rules; v9/v10 add noise hardening. */
export function classifierOptions(policy: Pick<ForecastPolicy, 'classifierGuards' | 'classifierNoiseFilter' | 'classifierV10NoiseFilter'> = activeForecastPolicy()): ClassifierOptions {
  if (policy.classifierV10NoiseFilter) return { guards: policy.classifierGuards, noiseFilter: true, v10NoiseFilter: true };
  return policy.classifierNoiseFilter ? { guards: policy.classifierGuards, noiseFilter: true } : { guards: policy.classifierGuards };
}

export function classifyHeadline(text: string, options: ClassifierOptions = classifierOptions()): SentimentResult[] {
  const v8 = options.guards === 'all';
  const v9 = options.noiseFilter === true;
  const v10 = options.v10NoiseFilter === true;
  if (TECHNICAL_ARTICLE.test(text)) return [];
  // v8+ does not end the headline at "U.S."; v7 keeps the production split.
  const headline = (v8 ? maskAbbreviations(text) : text).split(/[.!?](?:\s+|$)|\n/)[0];
  if (ROUNDUP_TITLE.test(headline)) return [];
  if (PERSONAL_FINANCE_TITLE.test(headline)) return [];
  if (v9 && (V9_EVERGREEN_EXPLAINER_TITLE.test(headline)
    || (V9_TOPICAL_TELLING_PREFIX.test(headline) && V9_TOPICAL_TELLING_SUFFIX.test(headline))
    || V9_PERSONAL_INVESTING_TITLE.test(headline))) return [];
  if (v10) {
    const titleSurface = normalizeV10Text(options.title ? plainArticleText(options.title) : text.split(/\n/)[0].slice(0, 240));
    if (V10_STOCK_RETROSPECTIVE_TITLE.test(titleSurface) || V10_HISTORICAL_STATS.test(titleSurface)) return [];
  }
  if (RECAP_ARTICLE.test(text)) return [];
  const rawHeadline = text.slice(0, headline.length);
  const hasUsEquityClause = v9 && rawHeadline.split(/\s*;\s*/).some(clause =>
    !V9_FOREIGN_INDICES.test(clause)
    && !V9_FOREIGN_EQUITY.test(clause)
    && V9_EQUITY_OR_MARKET.test(clause)
    && (V9_US_ABBR.test(clause) || V9_US_SUBJECT_WORD.test(clause)),
  );
  const foreignEquityOnly = v9
    ? (V9_FOREIGN_INDICES.test(text) || V9_FOREIGN_EQUITY.test(text)) && !V9_US_OR_GLOBAL_EQUITY.test(text) && !hasUsEquityClause
    : FOREIGN_EQUITY.test(text) && !GLOBAL_EQUITY.test(text);
  const seen = new Set<string>();
  const results: SentimentResult[] = [...cryptoPolicySignals(text), ...classifyNarratives(text, v8, v9).filter(row => row.category !== 'risk_sentiment' || !foreignEquityOnly || !!row.symbol)];
  const release = releaseHeadlineSignal(text);
  // v8: "Analysts forecast CPI 0.4% vs 0.2%" or "CPI was not 0.4%" is not a printed release.
  const releaseAt = release && v8 ? releaseMatch(text) : null;
  if (release && !(releaseAt && unassertedClaim(text, releaseAt))) {
    seen.add(`${release.category}:${release.value}`);
    results.push({ ...release, impact: ['inflation', 'employment'].includes(release.category) ? 'high' : 'medium',
      title: text.length > 80 ? text.slice(0, 77) + '...' : text, description: text, country: inferCountry(text) });
  }
  const inferredCountry = inferCountry(text);
  const explicitUsPolicySubject = /\bUS\b|\bU\.S\./.test(text) || /\b(united states|federal reserve|fed|fomc)\b/i.test(text);
  for (const rule of v8 ? [...RULES, ...V8_RULES] : RULES) {
    if (rule.category === 'dollar_strength' || rule.category === 'risk_sentiment') continue;
    // An unnamed move in another sentence must not override a named bank's policy.
    if (POLICY_CATEGORIES.has(rule.category) && NAMED_CENTRAL_BANK.test(text)) continue;
    // Generic central-bank/rate rules must not default to the Fed when a foreign country is detected.
    if (rule.category === 'fed_tone' && inferredCountry && inferredCountry !== 'US' && !explicitUsPolicySubject) continue;
    // Price verbs near an upcoming release do not describe the economic measure.
    if (rule.category === 'inflation' && !('adjectiveFirst' in rule) && !/\b(cpi|ppi|inflation|pce(?: price index)?)\s+(?:(?:is|was|has|have|remains?|came(?: in)?|comes(?: in)?|printed|prints)\s+)?(?:ris\w*|ros\w*|fell|fall\w*|drop\w*|cool\w*|accelerat\w*|slow\w*|climb\w*|hot\w*|high\w*|low\w*|beat\w*|miss\w*|up\b|down\b|sticky|moderate)/i.test(text)) continue;
    const candidates = POLICY_CATEGORIES.has(rule.category) ? policyContextSentences(text) : [text];
    for (const candidate of candidates) {
      if (POLICY_CATEGORIES.has(rule.category) && (isAnalystView(candidate) || unassertedPolicyContext(candidate, ''))) continue;
      for (const pattern of rule.patterns) {
        const match = pattern.exec(candidate);
        if (!match) continue;
        if (POLICY_CATEGORIES.has(rule.category) && isNegatedPolicyMove(candidate, match)) continue;
        if (POLICY_CATEGORIES.has(rule.category) && policyForecastRevision(candidate, match)) continue;
        if (v8 && !POLICY_CATEGORIES.has(rule.category) && unassertedClaim(candidate, match)) continue;
        if (v9 && rule.category === 'gdp' && rule.value === 'miss' && !/\bgdp\b/i.test(match[0]) && isSoftRecessionChatter(candidate, match)) continue;
        const key = `${rule.category}:${rule.value}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            category: rule.category,
            value: rule.value,
            impact: rule.impact,
            title: text.length > 80 ? text.slice(0, 77) + '...' : text,
            description: text,
            country: COUNTRY_SENSITIVE_CATEGORIES.has(rule.category) || rule.category === 'yields' ? inferCountry(text) : undefined,
          });
        }
      }
    }
  }
  // A text pointing both ways in one category carries no usable signal.
  return results.filter((result) => results.every((other) => other.category !== result.category || other.symbol !== result.symbol || other.value === result.value));
}

/**
 * The seam for a future structured extractor (for example a cached LLM call). Ingestion
 * depends on this shape, not on regex internals, so a replacement can be keyed by a content
 * hash plus prompt-schema version, validated strictly, and fall back to the regex classifier
 * on any failure. No paid calls are made here.
 */
export interface HeadlineExtractor {
  /** Changes whenever the extractor's output for the same text can change (cache key part). */
  readonly id: string;
  extract(text: string): Promise<SentimentResult[]>;
}

export function regexHeadlineExtractor(options: ClassifierOptions = classifierOptions()): HeadlineExtractor {
  const suffix = options.v10NoiseFilter ? '-v10' : options.noiseFilter ? '-v9' : '';
  return { id: `regex-${options.guards}${suffix}`, extract: async text => classifyHeadline(text, options) };
}

export function createEventFromClassification(
  classified: SentimentResult,
  source: string,
  url?: string,
  publishedAt?: string
): MacroEvent {
  const id = `live-${source}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    category: classified.category,
    title: classified.title,
    description: classified.description,
    timestamp: publishedAt ?? new Date().toISOString(),
    impact: classified.impact,
    value: classified.value,
    symbol: classified.symbol,
    country: classified.country,
    url,
    sourceName: source,
    evidenceType: 'headline',
  };
}

export function classifyEconomicEvent(
  eventName: string,
  actual: number | null,
  forecast: number | null
): { category: EventCategory; value: string } | null {
  // A directional surprise requires a finite actual and consensus, and a
  // nonzero difference. Trend data without consensus is a separate input.
  if (actual === null || forecast === null || !Number.isFinite(actual) || !Number.isFinite(forecast) || actual === forecast) return null;

  const name = eventName.toLowerCase();

  const isBeat = actual > forecast;

  // Regional Fed surveys name their publisher, not a policy action: score them as activity data.
  if (/\b(philadelphia|philly|richmond|kansas city|dallas|new york|ny|chicago)\s+fed\b|empire state/i.test(name)) {
    return /manufacturing|services|business|activity/i.test(name) ? { category: 'pmi', value: isBeat ? 'beat' : 'miss' } : null;
  }
  if (/interest rate decision|rate decision|fomc|federal funds|fed funds|\bbank rate\b/i.test(name)) {
    const category = /\bboe\b|bank of england|\bbank rate\b/i.test(name) ? 'boe_tone'
      : /\bfed\b|federal reserve|fomc|federal funds|fed funds/i.test(name) ? 'fed_tone' : null;
    return category ? { category, value: isBeat ? 'hawkish' : 'dovish' } : null;
  }
  // Any other central-bank release (balance sheet, votes, nowcasts) has no reliable tone mapping.
  if (/\bfed\b|federal reserve|central bank|\bboe\b|bank of england|\bmpc\b/i.test(name)) return null;

  if (/\bcpi\b|inflation|\bppi\b|\bpce\b.*price|personal consumption expenditures.*price/i.test(name)) {
    return { category: 'inflation', value: isBeat ? 'high' : 'low' };
  }
  if (/nonfarm|payroll|employment|unemployment|jobless|jobs/i.test(name)) {
    if (/unemployment|jobless/i.test(name)) {
      return { category: 'employment', value: isBeat ? 'weak' : 'strong' };
    }
    return { category: 'employment', value: isBeat ? 'strong' : 'weak' };
  }
  if (/gdp/i.test(name)) {
    return { category: 'gdp', value: isBeat ? 'beat' : 'miss' };
  }
  if (/pmi|manufacturing|services/i.test(name)) {
    return { category: 'pmi', value: isBeat ? 'beat' : 'miss' };
  }
  if (/retail sales|consumer spending|personal spending/i.test(name)) {
    return { category: 'retail_sales', value: isBeat ? 'beat' : 'miss' };
  }

  return null;
}
