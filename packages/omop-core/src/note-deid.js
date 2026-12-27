import { buildConceptLookup, tableAccessor } from './loader.js';
import {
  formatSuppressedPercent,
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

// Compact census-derived given-name lexicon for catching untitled person names (e.g. "John Smith", "Jane Q. Doe")
// without corrupting standard clinical terminology.
export const COMMON_GIVEN_NAMES = new Set([
  'aaron', 'abigail', 'adam', 'alan', 'albert', 'alexander', 'alexis', 'alice', 'amanda', 'amber', 'amy', 'andrea',
  'andrew', 'angela', 'ann', 'anna', 'anthony', 'arthur', 'ashley', 'austin', 'barbara', 'benjamin', 'betty',
  'beverly', 'billy', 'bobby', 'brandon', 'brenda', 'brian', 'brittany', 'bruce', 'bryan', 'carl', 'carol',
  'carolyn', 'catherine', 'charles', 'charlotte', 'cheryl', 'christian', 'christina', 'christine', 'christopher',
  'cynthia', 'daniel', 'danielle', 'david', 'deborah', 'debra', 'denise', 'dennis', 'diana', 'diane', 'donald',
  'donna', 'doris', 'dorothy', 'douglas', 'dylan', 'edward', 'elijah', 'elizabeth', 'emily', 'emma', 'eric',
  'ethan', 'eugene', 'evelyn', 'frances', 'frank', 'gabriel', 'gary', 'george', 'gerald', 'gloria', 'grace',
  'gregory', 'hannah', 'harold', 'heather', 'helen', 'henry', 'isabella', 'jack', 'jacob', 'jacqueline', 'james',
  'jane', 'janet', 'janice', 'jason', 'jean', 'jeffrey', 'jennifer', 'jeremy', 'jerry', 'jesse', 'jessica', 'joan',
  'joe', 'john', 'jonathan', 'jordan', 'jose', 'joseph', 'joshua', 'joyce', 'juan', 'judith', 'judy', 'julia',
  'julie', 'justin', 'karen', 'katherine', 'kathleen', 'kathryn', 'kayla', 'keith', 'kelly', 'kenneth', 'kevin',
  'kimberly', 'kyle', 'larry', 'laura', 'lauren', 'lawrence', 'linda', 'lisa', 'logan', 'louis', 'madison',
  'margaret', 'maria', 'marie', 'marilyn', 'mark', 'martha', 'mary', 'mason', 'matthew', 'megan', 'melissa',
  'michael', 'michelle', 'nancy', 'natalie', 'nathan', 'nicholas', 'nicole', 'noah', 'olivia', 'pamela', 'patricia',
  'patrick', 'paul', 'peter', 'philip', 'rachel', 'ralph', 'randy', 'raymond', 'rebecca', 'richard', 'robert',
  'roger', 'ronald', 'rose', 'roy', 'russell', 'ruth', 'ryan', 'samantha', 'samuel', 'sandra', 'sara', 'sarah',
  'scott', 'sean', 'sharon', 'shirley', 'sophia', 'stephanie', 'stephen', 'steven', 'susan', 'teresa', 'terry',
  'theresa', 'thomas', 'timothy', 'tyler', 'victoria', 'vincent', 'virginia', 'walter', 'wayne', 'william',
  'willie', 'zachary',
]);

// Words and clinical eponyms/phrases that must never be treated as a person's surname when paired with a given name
const NON_SURNAME_WORDS = new Set([
  'am', 'pm', 'and', 'are', 'at', 'by', 'clinic', 'day', 'days', 'department', 'disease', 'dose', 'for', 'from',
  'had', 'has', 'have', 'hospital', 'in', 'is', 'lab', 'may', 'mg', 'ml', 'no', 'not', 'of', 'on', 'or', 'patient',
  'per', 'pt', 'result', 'results', 'sample', 'seen', 'service', 'specimen', 'stable', 'status', 'syndrome', 'test',
  'the', 'to', 'unit', 'visit', 'was', 'were', 'with',
  // Common clinical findings & medical eponyms (e.g., Austin Flint murmur, Charles Bonnet syndrome, Frank Blood, Rose Bengal, Jack Knife)
  'bengal', 'blood', 'bonnet', 'flint', 'knife', 'murmur', 'noted', 'position', 'reflex', 'sign', 'stain', 'titer',
]);

// Recognized medical eponym pairs (lowercase "first last") that must never be redacted as person names,
// even when followed by clinical terms (murmur, syndrome, stain, position, test, sign, score, scale, index).
const CLINICAL_EPONYM_PAIRS = new Set([
  'austin flint', 'charles bonnet', 'rose bengal', 'jack knife', 'frank blood',
  'thomas test', 'allen test', 'weber test', 'rinne test', 'bell palsy', 'parkinson disease',
  'alzheimer disease', 'crohn disease', 'hodgkin lymphoma', 'addison disease', 'graves disease',
  'cushing syndrome', 'marfan syndrome', 'raynaud phenomenon', 'guillain barre', 'charcot marie',
  'mallory weiss', 'zollinger ellison', 'wernicke korsakoff', 'salter harris', 'osgood schlatter',
  'legg calve', 'goodpasture syndrome', 'barthel index', 'apgar score', 'glasgow coma',
  'beck depression', 'hamilton depression', 'katz index', 'lawton scale', 'braden scale',
  'morse fall', 'wells score', 'wells criteria', 'ranson criteria', 'bishop score', 'grace score',
  'child pugh', 'meld score', 'sofa score', 'apache score', 'timi score', 'framingham score',
  'fowler position', 'sims position', 'trendelenburg position', 'lithotomy position',
  'williams syndrome', 'turner syndrome', 'edwards syndrome', 'patau syndrome', 'angelman syndrome',
  'prader willi', 'ehlers danlos', 'sjogren syndrome', 'kawasaki disease', 'alport syndrome',
  'fanconi syndrome', 'bartter syndrome', 'gitelman syndrome', 'liddle syndrome', 'conn syndrome',
  'hashimoto thyroiditis', 'sheehan syndrome', 'boerhaave syndrome', 'hirschsprung disease',
  'whipple procedure', 'gilbert syndrome', 'dubin johnson', 'budd chiari', 'reye syndrome',
  'horner syndrome', 'wallenberg syndrome', 'pancoast tumor', 'meigs syndrome', 'asherman syndrome',
  'peyronie disease', 'dupuytren contracture', 'morton neuroma', 'smith fracture', 'jones fracture',
  'colles fracture', 'barton fracture', 'bennett fracture', 'hill sachs', 'henoch schonlein',
  'churg strauss', 'takayasu arteritis', 'menetrier disease', 'zenker diverticulum', 'meckel diverticulum',
]);

// Medical acronyms that must not be treated as ALL-CAPS surnames when adjacent to an ALL-CAPS given name
const CLINICAL_ALLCAPS_WORDS = new Set([
  'CT', 'MRI', 'MRA', 'MRV', 'EKG', 'ECG', 'EEG', 'EMG', 'ICU', 'NICU', 'PICU', 'MICU', 'SICU', 'CCU', 'ED', 'ER', 'OR',
  'WBC', 'RBC', 'HGB', 'HCT', 'PLT', 'MCV', 'MCH', 'MCHC', 'RDW', 'BUN', 'CR', 'INR', 'PT', 'PTT', 'APTT', 'ESR', 'CRP',
  'ALT', 'AST', 'ALP', 'GGT', 'LDH', 'CK', 'BNP', 'TSH', 'PSA', 'ANA', 'PCR', 'RNA', 'DNA', 'CSF', 'ABG', 'VBG', 'UA',
  'CBC', 'BMP', 'CMP', 'LFT', 'HIV', 'HBV', 'HCV', 'COPD', 'GERD', 'CHF', 'CAD', 'HTN', 'HLD', 'DM', 'CKD', 'ESRD', 'AKI',
  'DVT', 'PE', 'MI', 'STEMI', 'NSTEMI', 'CVA', 'TIA', 'AFIB', 'NSR', 'VT', 'VF', 'CPR', 'AED', 'BP', 'HR', 'RR', 'SPO2',
  'PRN', 'BID', 'TID', 'QID', 'QD', 'QHS', 'PO', 'IV', 'IM', 'SC', 'SQ', 'SL', 'PR', 'STAT', 'NKA', 'NKDA', 'DNR', 'DNI',
  'PICC', 'PEG', 'NGT', 'ET', 'CPAP', 'BIPAP', 'OD', 'OS', 'OU', 'MD', 'DO', 'RN', 'NP', 'PA', 'DOB', 'MRN', 'SSN', 'NOTE',
]);

// Genuine EHR section headings and clinical action verbs that must NOT be treated as person names
// even right after a label or honorific (kept separate from surname-compatible words like "Head", "Day", "May", "Flint", "See", "Blood").
const CLINICAL_HEADING_WORDS = new Set([
  'abdomen', 'age', 'allergies', 'allergy', 'assessment', 'bmi', 'cardiovascular', 'chest',
  'chief', 'clinical', 'complaint', 'complaints', 'course', 'date', 'department', 'diagnosis',
  'diagnoses', 'discharge', 'dob', 'emergency', 'eval', 'evaluation', 'exam', 'examination',
  'extremities', 'family', 'findings', 'heent', 'height', 'history', 'hospital', 'hpi', 'imaging',
  'impression', 'labs', 'laboratory', 'medical', 'medication', 'medications', 'meds', 'mrn',
  'musculoskeletal', 'note', 'notes', 'objective', 'oxygen', 'past', 'physical', 'plan',
  'pmh', 'present', 'pressure', 'problem', 'problems', 'procedure', 'procedures', 'progress',
  'psychiatric', 'pulmonary', 'pulse', 'radiology', 'rate', 'reason', 'respiratory', 'review',
  'ros', 'saturation', 'score', 'sex', 'social', 'status', 'subjective', 'summary', 'surgical',
  'symptom', 'symptoms', 'temp', 'temperature', 'vitals', 'weight', 'x-ray', 'xray',
]);

// Multi-word clinical phrases where the first word can also be a surname (e.g. "Blood Pressure",
// "Heart Rate", "Pain Scale") so contextual detection preserves clinical headings without dropping "Priya Blood" or "Priya Pain".
const CLINICAL_HEADING_PHRASES = new Set([
  'call placed', 'heart failure', 'infectious diseases', 'lactated ringers', 'wound care',
  'blood count', 'blood culture', 'blood gas', 'blood glucose', 'blood loss', 'blood pressure',
  'blood sugar', 'blood type', 'body mass', 'chest x-ray', 'chief complaint', 'discharge summary',
  'emergency department', 'family history', 'heart rate', 'hospital course', 'lab results',
  'mental status', 'oxygen saturation', 'pain assessment', 'pain level', 'pain rating', 'pain scale',
  'pain score', 'past history', 'physical exam', 'respiratory rate', 'social history', 'vital signs',
]);

// Clinical measurement/label nouns that are valid surnames in isolation ("Priya Pain", "Priya Scale", "Priya Blood"),
// but indicate a clinical heading/metric when immediately followed by ":" or a numeric value ("Scale: 4", "Pain 4/10").
const COLON_CLINICAL_LABEL_WORDS = new Set([
  ...CLINICAL_HEADING_WORDS,
  'blood', 'count', 'dose', 'grade', 'heart', 'index', 'intake', 'level', 'output', 'pain',
  'rating', 'ratio', 'scale', 'stage', 'titer', 'vital',
]);

// Function/role words that must not be treated as a single-token surname immediately after an honorific
// (e.g. "Mr. The", "Seen by Dr.\nPatient tolerated...") while preserving surnames like "May", "Flint", "Day", "Head", "See", "Blood", "Pain".
const HONORIFIC_NON_NAME_WORDS = new Set([
  'and', 'are', 'for', 'from', 'had', 'has', 'have', 'not', 'patient', 'pt', 'that', 'the',
  'this', 'was', 'were', 'with',
]);

// Clinical, anatomical, and temporal modifiers that must not trigger single-token first-name fallback
// before a heading/metric (e.g. "Patient: High Blood Pressure: 120/80", "Patient: Abdominal Pain Score: 4",
// "Patient: Morning Blood Pressure: 120/80"). Never blocks 2-token person names.
const CLINICAL_QUALIFIER_WORDS = new Set([
  ...HONORIFIC_NON_NAME_WORDS,
  'abdominal', 'acute', 'admission', 'afternoon', 'ambulatory', 'arm', 'arterial', 'average',
  'back', 'baseline', 'bedside', 'bilateral', 'bone', 'brain', 'capillary', 'cardiac', 'central',
  'cervical', 'chronic', 'complete', 'control', 'cranial', 'current', 'daily', 'diastolic',
  'elevated', 'epigastric', 'evening', 'exercise', 'eye', 'facial', 'fasting', 'final', 'flank',
  'followup', 'foot', 'gastric', 'general', 'hand', 'head', 'hepatic', 'high', 'hip', 'home',
  'hourly', 'inguinal', 'initial', 'inpatient', 'intermittent', 'intestinal', 'intraoperative',
  'intrapartum', 'joint', 'kidney', 'knee', 'latest', 'left', 'leg', 'limb', 'liver', 'low',
  'lower', 'lumbar', 'lung', 'maximum', 'mean', 'mild', 'minimum', 'moderate', 'morning', 'muscle',
  'muscular', 'neck', 'negative', 'nerve', 'neurologic', 'neuropathic', 'new', 'night', 'no',
  'nocturnal', 'none', 'normal', 'ocular', 'office', 'oral', 'orthostatic', 'outpatient', 'overall',
  'peak', 'pelvic', 'perineal', 'peripheral', 'persistent', 'pleuritic', 'positive', 'postop',
  'postoperative', 'postprandial', 'preop', 'preoperative', 'preprandial', 'prior', 'pulmonary',
  'random', 'recent', 'rectal', 'renal', 'repeat', 'resting', 'right', 'routine', 'sacral',
  'seated', 'severe', 'shoulder', 'sinus', 'sitting', 'skin', 'somatic', 'spinal', 'stable',
  'standing', 'sternal', 'stomach', 'substernal', 'supine', 'systolic', 'target', 'thoracic',
  'throat', 'total', 'triage', 'unilateral', 'upper', 'urinary', 'usual', 'uterine', 'vaginal',
  'vascular', 'venous', 'visceral', 'vital', 'whole', 'worst', 'wrist',
]);

// All-caps vital/lab header acronyms (plus mixed-case SpO2/Spo2) that indicate a clinical metric when followed by ":" or a non-age value.
const CLINICAL_VITAL_ACRONYMS = new Set([
  'BP', 'HR', 'RR', 'SPO2', 'SpO2', 'Spo2', 'BMI', 'DOB', 'MRN', 'WBC', 'RBC', 'HGB', 'HCT', 'PLT',
  'INR', 'TSH', 'PSA', 'BUN', 'CR', 'ALT', 'AST', 'BNP', 'CRP', 'ESR', 'CK', 'LDH',
]);

// Non-name clinical nouns that appear as the 2nd token of an eponym in CLINICAL_EPONYM_PAIRS
// (distinguishing clinical terms like "Wells Score", "Braden Scale", "Parkinson Disease" from
// surname-compatible eponyms like "Frank Blood", "Mallory Weiss", "Charles Bonnet", "Salter Harris").
const CLINICAL_EPONYM_SECOND_WORDS = new Set([
  'arteritis', 'coma', 'contracture', 'criteria', 'depression', 'disease', 'diverticulum',
  'fall', 'fracture', 'index', 'lymphoma', 'murmur', 'neuroma', 'palsy', 'phenomenon', 'position',
  'procedure', 'scale', 'score', 'syndrome', 'test', 'thyroiditis', 'tumor',
]);

const EPONYM_SURNAME_WORDS = new Set(['bengal', 'blood', 'bonnet', 'flint', 'knife']);

const EPONYM_LABEL_FOLLOWERS = /^[ \t]+(?:score|scale|index|criteria|class|classification|grade|stage|type|tear|laceration|murmur|syndrome|disease|stain|dye|solution|position|sign|phenomenon|triad|reflex|maneuver|titer|assay|fracture|lesion|deformity|defect|impaction|injury|purpura|vasculitis|nephritis|granulomatosis|encephalopathy|spasticity|rigidity|tooth|perthes)\b/i;

const FRANK_BLOOD_CLINICAL_RE = /^[ \t]+(?:pressure\b|(?:(?:seen|observed|found|noted|present)[ \t]+)?(?:in|per|on|from)[ \t]+(?:the[ \t]+)?(?:stool|urine|sputum|emesis|vomitus|rectum|rectal|dre|vagina|vaginal|nose|nares|mouth|throat|wound|drain|dressing|diaper|toilet|bowl|lavage|aspirate|effusion|fluid|csf|sample|specimen)\b(?![ \t]+(?:room|clinic|center|centre|care|unit|ward|dept|department|office|suite|service|team|consult|program)\b)|(?:stool|urine|sputum|emesis|vomitus|rectum|streaking)\b)/i;

const SALTER_CREDENTIAL_RE = /^(?:[ \t]*,[ \t]*|[ \t]+)(?:M\.?D\.?|D\.?O\.?|R\.?N\.?|N\.?P\.?|P\.?A\.?|Ph\.?D\.?|M\.?B\.?B\.?S\.?|M\.?B\.?Ch\.?B\.?|F\.?R\.?A\.?C\.?[SP]\.?|D\.?D\.?S\.?|D\.?M\.?D\.?|D\.?P\.?M\.?|Pharm\.?D\.?|M\.?P\.?H\.?|F\.?A\.?C\.?[SP]\.?|Jr\.?|Sr\.?)(?=\s|$|[,;.)\]!?:/-])/i;

const EXPLICIT_PERSON_NAME_LABEL_RE = /\b(?:Name|Signed(?:[ \t]+by)?|Dictated(?:[ \t]+by)?|Co-?signed(?:[ \t]+by)?|Verified(?:[ \t]+by)?|Authored(?:[ \t]+by)?|Reviewed[ \t]+by|Prepared[ \t]+by|Referred[ \t]+by|Ordered[ \t]+by|Completed[ \t]+by|Attending|PCP|Provider|Clinician|Doctor|Physician|Surgeon|Resident|Fellow|Nurse|Contact|Spouse|Daughter|Son|Mother|Father)\b/i;

// Recognizes demographic age/sex expressions ("36-year-old", "42M", "45F", ", 52M", "34 y/o", "61 F")
// so surnames followed by an age ("Priya Blood 36-year-old", "Wei Pain 45F") are never mistaken for metrics.
const AGE_OR_SEX_NUM_RE = /^(?:,[ \t]*|[ \t]+)\d{1,3}(?:[ \t-]*(?:[MF]\b|y\/?o\b|y\.o\.|yo\b)|[-\s]+(?:year|yr)s?(?:[-\s]*old)?\b)/i;
const SCORE_FRACTION_RE = /^[ \t]+\d+(?:\.\d+)?[ \t]*\/[ \t]*\d+/;

const CLINICAL_VERB_OR_HEADING_STOP_WORDS = new Set([
  ...CLINICAL_HEADING_WORDS,
  'admitted', 'arrived', 'began', 'complains', 'denied', 'denies', 'diagnosed', 'discharged',
  'discussed', 'endorsed', 'endorses', 'evaluated', 'examined', 'followed', 'had', 'has', 'have',
  'is', 'no', 'none', 'normal', 'noted', 'ordered', 'please', 'prescribed', 'presented', 'presenting',
  'presents', 'received', 'recommended', 'referred', 'reported', 'reports', 'reviewed', 'scheduled',
  'seen', 'signed', 'stable', 'started', 'stated', 'states', 'underwent', 'was', 'were',
]);

// Clinical verbs, headings, and prose starters that must NOT be consumed as optional 3rd+ trailing name tokens
// when capitalized after a person's full name (e.g. "John Smith Denies chest pain").
// Surname-homographs like "Pain", "Blood", and "Scale" are handled contextually via CLINICAL_HEADING_PHRASES + ':'.
const CLINICAL_TRAILING_STOP_WORDS = new Set([
  ...NON_SURNAME_WORDS,
  ...CLINICAL_VERB_OR_HEADING_STOP_WORDS,
  'baseline', 'bilateral', 'cardiac', 'current', 'fever', 'follow', 'followup', 'general',
  'head', 'heart', 'index', 'initial', 'left', 'lung', 'lungs', 'neck', 'neuro', 'neurologic',
  'prior', 'recent', 'regular', 'renal', 'report', 'right', 'screening', 'see', 'skin',
  'testing', 'tests', 'therapy', 'today', 'treatment', 'vital', 'yesterday',
]);

// Honorific titles that must never be consumed as a standalone given name or surname
const HONORIFIC_TITLES = new Set(['dr', 'mr', 'mrs', 'ms', 'miss', 'prof']);

// Explicit clinician / signature labels with a colon on the SAME line that may precede a single surname
const SINGLE_SURNAME_COLON_LABEL_RE = /\b(?:Name|Attending|PCP|Provider|Clinician|Physician|Surgeon|Resident|Registrar|Consultant|Fellow|Nurse|(?:Electronically[ \t]+signed|Co-?signed|Signed|Dictated|Authored)[ \t]+by)[ \t]*[*_]{0,2}:[*_]{0,2}[ \t]*$/i;

// Colon-less signature phrases that may precede a single surname (or 2 capitalized words without extra evidence)
const STRONG_SIGNATURE_BY_RE = /^(?:Electronically[ \t]+signed|Co-?signed|Signed|Dictated|Authored)[ \t]+by$/i;

// Follower permitted immediately after a bare single-word surname (end of line/text, punctuation, or person verb)
const SINGLE_SURNAME_FOLLOWER_RE = /^(?:$|\r?\n|[,;.)(\]!?/]|[ \t]+(?:$|\r?\n|[,;.)(\]!?/]|(?:reviewed|saw|examined|agrees|agreed|concurs|concurred|notified|informed|attested|signed|dictated|cosigned|co-signed|evaluated|assessed|consulted|approved|ordered|performed|operated|discharged|admitted|called|paged|present|aware|updated|followed|discussed|stated|noted|wrote|verified|authored|completed|on[ \t]+call)\b))/;

// Structural surname patterns: Celtic/apostrophe prefixes, two capitalized hyphenated parts, or high-precision international endings
const SURNAME_PREFIX_SHAPE_RE = /^(?:O['\u2019]\p{Lu}\p{Ll}+|Mc\p{Lu}\p{Ll}+|Mac\p{Lu}\p{Ll}{2,}|D['\u2019]\p{Lu}\p{Ll}+)$/u;
const SURNAME_HYPHEN_SHAPE_RE = /^(\p{Lu}\p{Ll}{2,18})-(\p{Lu}\p{Ll}{2,18})$/u;
const SURNAME_SUFFIX_SHAPE_RE = /^\p{Lu}\p{Ll}{2,}(?:mann|berg|stein|baum|witz|wicz|wski|wsky|ski|sky|sson|sen|ez|opoulos|akis|idis|enko|chuk|vich|vych|ashvili|idze|escu)$/u;
const NON_SURNAME_SEN_WORDS = new Set(['arisen', 'chosen', 'essen', 'lessen', 'loosen', 'risen', 'worsen']);

// Clinical and abstract noun endings that surnames virtually never have (using explicit disease stems for -oma so real surnames like Koroma/Thoma stay redacted)
export const CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE = /(?:tion|sion|osis|itis|emia|aemia|ectomy|otomy|ostomy|plasty|graphy|scopy|gram|pathy|uria|pnea|order|ulfate|loride|iosus|ective|ity|ness|(?:carcin|lymph|melan|sarc|aden|gli|mening|blast|myel|neur|ha?emat|fibr|lip|angi|granul|terat|glauc|papill|chondr|oste|leiomy|rhabdomy|schwann|thym|mesotheli|pheochromocyt|insulin|gastrin|prolactin|retinoblast|neuroblast|nephroblast|hepatoblast|cholangiocarcin|osteosarc|liposarc|fibrosarc|angiosarc)oma)$/i;

// Bundled international common surnames (diacritic-stripped lowercase), vetted to exclude clinical/anatomical words
export const COMMON_SURNAMES = new Set([
  'ackerman', 'adams', 'adeyemi', 'agarwal', 'aguilar', 'ahmed', 'albrecht', 'alexander', 'ali',
  'allen', 'almeida', 'alvarez', 'alves', 'amato', 'andersen', 'anderson', 'andersson', 'andrews',
  'aoki', 'armstrong', 'arnaud', 'arnold', 'arora', 'asplund', 'aubert', 'bailey', 'bains',
  'bajaj', 'baker', 'bakker', 'banerjee', 'barbieri', 'barker', 'barnes', 'bauer', 'baumann',
  'becker', 'benedetti', 'bennett', 'benoit', 'benson', 'berger', 'bergman', 'bernard', 'bernardi', 'bertram',
  'bertrand', 'bhatia', 'bhatt', 'bianchi', 'blanchard', 'bohm', 'bonnet', 'booth', 'bose',
  'botha', 'bourgeois', 'boyd', 'boyer', 'boyle', 'bradley', 'brandt', 'braun', 'brennan',
  'brouwer', 'brown', 'brunet', 'bryant', 'bui', 'burton', 'butler', 'byrne', 'cameron',
  'campbell', 'caputo', 'cardoso', 'caron', 'carpenter', 'carroll', 'carter', 'caruso',
  'carvalho', 'castillo', 'castro', 'cattaneo', 'chandra', 'chang', 'chapman', 'chatterjee',
  'chauhan', 'chavez', 'chen', 'chevalier', 'choi', 'chopra', 'choudhary', 'christensen',
  'christiansen', 'clark', 'clarke', 'coelho', 'coleman', 'colin', 'collins', 'colombo',
  'cooper', 'coppola', 'correia', 'craig', 'crawford', 'cruz', 'cunningham', 'curtis', 'dabrowski',
  'daniels', 'danielsson', 'das', 'davies', 'davis', 'dawson', 'dekker', 'delgado', 'deng',
  'desai', 'deshmukh', 'dhillon', 'diaz', 'dietrich', 'dijkstra', 'dinh', 'dixon', 'dlamini',
  'doherty', 'dority', 'doyle', 'duarte', 'dubey', 'dubois', 'duda', 'dudek', 'dufour', 'dumas', 'dumont',
  'duncan', 'dunn', 'dunne', 'duong', 'dupont', 'dupuy', 'durand', 'edwards', 'eklund', 'elliott',
  'ellis', 'endo', 'engstrom', 'eriksson', 'esposito', 'estrada', 'evans', 'fabbri', 'fabre',
  'farouk', 'farrell', 'faure', 'feng', 'ferguson', 'fernandes', 'ferrara', 'ferrari', 'ferraro',
  'ferreira', 'ferri', 'fischer', 'fisher', 'fitzgerald', 'fletcher', 'flores', 'fontana',
  'forsberg', 'foster', 'fournier', 'franke', 'franklin', 'fraser', 'fredriksson', 'freeman',
  'friedrich', 'fujii', 'fujimoto', 'fujiwara', 'fukuda', 'furness', 'gaillard', 'gallagher', 'galli',
  'garcia', 'gardner', 'garnier', 'garrity', 'gerard', 'ghosh', 'gibbs', 'gibson', 'gill', 'giordano',
  'girard', 'giraud', 'giuliani', 'gomes', 'gomez', 'goncalves', 'gonzalez', 'graham', 'greco',
  'greene', 'grewal', 'griffin', 'griffiths', 'guerin', 'guerrero', 'guillot', 'gunther', 'guo',
  'gupta', 'gustafsson', 'gutierrez', 'haas', 'haddad', 'hansen', 'hansson', 'harada', 'hardy',
  'harkness', 'harper', 'harris', 'harrison', 'hartmann', 'harvey', 'hasegawa', 'hashimoto', 'hassan',
  'hawkins', 'hayashi', 'hayes', 'haynes', 'henderson', 'hendriks', 'henriksson', 'hernandez',
  'herrera', 'herrmann', 'hicks', 'hirano', 'hoang', 'hobbs', 'hoffmann', 'hofmann', 'holmes',
  'holness', 'hong', 'howard', 'howell', 'huang', 'huber', 'hubert', 'hudson', 'hughes', 'hussein', 'huynh',
  'hwang', 'ibrahim', 'ikeda', 'imai', 'ingram', 'inoue', 'ishida', 'ishii', 'ishikawa', 'ivanov', 'iyer',
  'jackson', 'jadhav', 'jakobsson', 'jang', 'jansson', 'janssen', 'jenkins', 'jensen', 'jeon',
  'jimenez', 'johansen', 'johansson', 'johnson', 'johnston', 'jones', 'jonsson', 'jorgensen',
  'joshi', 'kaneko', 'kapoor', 'karlsson', 'kato', 'kaur', 'keller', 'kelley', 'kelly',
  'kennedy', 'kerr', 'khalil', 'khan', 'khanna', 'khoury', 'khumalo', 'kim', 'kimura',
  'kobayashi', 'koch', 'kohler', 'kondo', 'kowalczyk', 'koyama', 'kozlov', 'kramer', 'kraus',
  'krause', 'krishnan', 'kristensen', 'krol', 'kruger', 'kubo', 'kudo', 'kuhn', 'kulkarni',
  'kumar', 'kuznetsov', 'kwak', 'kwon', 'lacroix', 'lambert', 'lange', 'larsen', 'larsson',
  'laurent', 'laverty', 'lawrence', 'lawson', 'leclerc', 'lecomte', 'lee', 'lefebvre', 'lefevre', 'lehmann',
  'lemaire', 'lemoine', 'leroux', 'leroy', 'lewis', 'liang', 'liao', 'lin', 'lindberg',
  'lindgren', 'lindqvist', 'lindstrom', 'liu', 'lloyd', 'lombardi', 'lopes', 'lopez', 'lorenz',
  'ludwig', 'lundberg', 'lundgren', 'lundin', 'lundqvist', 'madsen', 'magnusson', 'maier',
  'malhotra', 'malik', 'mancini', 'mansour', 'marchetti', 'mariani', 'marini', 'marino',
  'marques', 'marshall', 'martin', 'martinelli', 'martinez', 'martini', 'martino', 'martins',
  'maruyama', 'masuda', 'matsuda', 'matsumoto', 'matthews', 'mattsson', 'mayer', 'mazur', 'mazza',
  'mccarthy', 'mccoy', 'mcdonald', 'mcdowell', 'mcgarrity', 'mackenzie', 'medina', 'mehta', 'meier', 'meijer',
  'mendes', 'mendoza', 'menon', 'mensah', 'mercier', 'messina', 'meunier', 'meyer', 'miller',
  'mishra', 'mitchell', 'miura', 'miyamoto', 'miyazaki', 'mohammed', 'mokoena', 'moller',
  'montanari', 'monteiro', 'montgomery', 'moore', 'morales', 'moreau', 'moreira', 'morel',
  'moreno', 'moretti', 'morgan', 'moriarity', 'morita', 'morris', 'morrison', 'morton', 'mueller', 'mukherjee',
  'mulder', 'muller', 'murakami', 'murata', 'murphy', 'murray', 'myers', 'naidoo', 'nair',
  'nakagawa', 'nakamura', 'nakano', 'nakayama', 'nasser', 'ndlovu', 'nelson', 'neumann', 'ngo',
  'nguyen', 'nichols', 'nielsen', 'nilsson', 'nishimura', 'nkosi', 'nolan', 'norman', 'norton',
  'nowak', 'nunes', 'nyberg', 'ogawa', 'okada', 'okafor', 'okamoto', 'oliveira', 'olofsson',
  'olsen', 'olson', 'olsson', 'orlov', 'ortega', 'ortiz', 'osei', 'otsuka', 'owen', 'palmer',
  'palmieri', 'palumbo', 'pandey', 'parisi', 'park', 'parker', 'patel', 'patil', 'patterson',
  'pavlov', 'payet', 'payne', 'pearson', 'pedersen', 'pellegrini', 'pellegrino', 'peng',
  'pereira', 'perez', 'perkins', 'perry', 'persson', 'peters', 'petersen', 'peterson', 'petrov',
  'pettersson', 'pfeiffer', 'pham', 'phan', 'phillips', 'picard', 'pierce', 'pillai', 'pohl',
  'popov', 'porter', 'poulsen', 'powell', 'prasad', 'qian', 'quinn', 'raman', 'ramirez', 'ramos',
  'rao', 'rashid', 'rasmussen', 'reddy', 'reid', 'renard', 'renaud', 'reyes', 'reynolds',
  'ribeiro', 'ricci', 'richards', 'richardson', 'richter', 'riley', 'rinaldi', 'riviere',
  'rizzi', 'rizzo', 'roberts', 'robertson', 'robinson', 'rodrigues', 'rodriguez', 'rogers',
  'rolland', 'romano', 'romero', 'ross', 'rossetti', 'rossi', 'rousseau', 'ruiz', 'russell',
  'russo', 'ryan', 'saito', 'sakai', 'sakamoto', 'salem', 'samuelsson', 'sanchez', 'sandberg',
  'sanders', 'sandhu', 'santoro', 'santos', 'sasaki', 'sato', 'sauer', 'saxena', 'schafer',
  'schmidt', 'schmitt', 'schmitz', 'schneider', 'scholz', 'schreiber', 'schroder', 'schubert',
  'schulz', 'schulze', 'schumacher', 'schuster', 'scott', 'seidel', 'sethi', 'shah', 'sharma',
  'shaw', 'shibata', 'shimizu', 'shin', 'sidhu', 'sikora', 'silva', 'silvestri', 'simmons',
  'simon', 'simpson', 'singh', 'sinha', 'sjoberg', 'smirnov', 'smit', 'smith', 'smits', 'snyder',
  'soares', 'sokolov', 'sorensen', 'sorrentino', 'sousa', 'souza', 'spencer', 'srivastava',
  'stephens', 'stepien', 'stevens', 'stewart', 'subramanian', 'sugawara', 'sugiyama', 'sullivan',
  'sundaram', 'suzuki', 'svensson', 'takada', 'takagi', 'takahashi', 'takeda', 'takeuchi',
  'tamura', 'tanaka', 'tandon', 'taniguchi', 'taylor', 'teixeira', 'thakur', 'thomas', 'thompson',
  'thomsen', 'thomson', 'tiwari', 'torres', 'tran', 'truong', 'tucker', 'turner', 'uchida',
  'ueda', 'ueno', 'valentini', 'vargas', 'varma', 'verma', 'vidal', 'vieira', 'vincent', 'visser',
  'vogt', 'voigt', 'volkov', 'wada', 'wagner', 'walker', 'wallace', 'wallin', 'walsh', 'walter',
  'walton', 'wang', 'warren', 'watanabe', 'watkins', 'watson', 'watts', 'weaver', 'webb', 'weber',
  'weiss', 'werner', 'white', 'wikstrom', 'williams', 'williamson', 'willis', 'wilson', 'winkler',
  'wolff', 'wolfram', 'wong', 'wright', 'wu', 'xiao', 'xie', 'xiong', 'yadav', 'yamada', 'yamaguchi', 'yamamoto',
  'yamazaki', 'yang', 'yokoyama', 'yoon', 'yoshida', 'young', 'zhang', 'zhao', 'zheng', 'zhou',
  'zhu', 'ziegler', 'zimmermann',
]);

// Clinical roles, specialties, and institutional nouns that must not be redacted after signatures/labels
const CLINICAL_ROLE_OR_INSTITUTION_WORDS = new Set([
  'adult', 'agency', 'ambulance', 'anaesthesia', 'anesthesia', 'anesthesiology', 'application',
  'aprn', 'assistant', 'attending', 'attorney', 'audiology', 'board', 'brother', 'cardiology',
  'care', 'center', 'centre', 'chart', 'child', 'clinic', 'clinician', 'cm', 'cna', 'committee',
  'consent', 'consultant', 'control', 'coordinator', 'court', 'crna', 'daughter', 'decision',
  'dental', 'dentistry', 'department', 'dept', 'dermatology', 'dictation', 'dietary', 'dietetics',
  'director', 'do', 'doctor', 'document', 'dragon', 'employer', 'ems', 'emt', 'endocrinology', 'engine',
  'ent', 'facility', 'family', 'father', 'fellow', 'file', 'floor', 'form', 'gastroenterology',
  'geriatrics', 'group', 'guardian', 'guideline', 'guidelines', 'gynaecology', 'gynecology',
  'hematology', 'hospice', 'hospital', 'husband', 'imaging', 'infection', 'insurance', 'insurer',
  'interface', 'intern', 'interpreter', 'kin', 'lab', 'laboratory', 'letter', 'lpn', 'lvn', 'ma',
  'maker', 'manager', 'md', 'medicine', 'member', 'midwife', 'module', 'mother', 'naturallyspeaking', 'neonatology',
  'nephrology', 'neurology', 'neurosurgery', 'np', 'nurse', 'nursing', 'nutrition', 'observation',
  'obstetrics', 'office', 'oncology', 'ophthalmology', 'optometry', 'order', 'orders',
  'orthopaedics', 'orthopedics', 'ot', 'otolaryngology', 'pa', 'pacu', 'paediatrics', 'palliative',
  'parent', 'parents', 'parties', 'partner', 'party', 'pathology', 'payer', 'pcp', 'pediatrics',
  'pgy', 'pharmacist', 'pharmacy', 'physician', 'physicians', 'podiatry', 'police', 'policy',
  'portal', 'practitioner', 'process', 'program', 'protocol', 'provider', 'proxy', 'psychiatry',
  'pt', 'pulmonology', 'radiology', 'recognition', 'record', 'rehab', 'rehabilitation', 'relative',
  'representative', 'resident', 'rheumatology', 'rn', 'rt', 'school', 'scribe', 'script',
  'service', 'sister', 'software', 'son', 'specialist', 'spouse', 'staff', 'standing', 'stepdown',
  'sterile', 'student', 'substitute', 'surgeon', 'surgery', 'sw', 'system', 'team', 'technician',
  'technique', 'telemetry', 'template', 'therapist', 'therapy', 'transcription', 'transport',
  'ultrasound', 'unit', 'urology', 'vendor', 'voice', 'ward', 'wife', 'witness', 'worker',
]);

// Words that must never be redacted as a single-token surname after a clinician/signature label
const SINGLE_SURNAME_CLINICAL_STOP_WORDS = new Set([
  ...HONORIFIC_TITLES,
  ...NON_SURNAME_WORDS,
  ...HONORIFIC_NON_NAME_WORDS,
  ...CLINICAL_VERB_OR_HEADING_STOP_WORDS,
  ...CLINICAL_QUALIFIER_WORDS,
  ...CLINICAL_TRAILING_STOP_WORDS,
  ...CLINICAL_ROLE_OR_INSTITUTION_WORDS,
  'above', 'absent', 'administered', 'agreed', 'agrees', 'alert', 'all', 'approved', 'approves',
  'asleep', 'confused', 'deceased', 'retired',
  'assessed', 'assigned', 'attached', 'authorized', 'auto', 'automated', 'available', 'awake',
  'aware', 'backup', 'below', 'benign', 'both', 'called', 'case', 'chief', 'clear', 'comfortable',
  'computer', 'concurs', 'consulted', 'consulting', 'contacted', 'counseled', 'counselled',
  'covering', 'critical', 'declined', 'default', 'deferred', 'educated', 'electronic',
  'electronically', 'email', 'emergency', 'ethics', 'external', 'fax', 'improved', 'improving',
  'infectious', 'informed', 'instructed', 'intact', 'intensive', 'internal', 'involved', 'legal',
  'listed', 'local', 'mail', 'medical', 'monitored', 'multiple', 'na', 'nil', 'notified',
  'observed', 'ok', 'okay', 'oncall', 'oriented', 'other', 'outside', 'paediatric', 'paged',
  'pediatric', 'pending', 'per', 'phone', 'plastic', 'present', 'primary', 'referring', 'refused',
  'remote', 'resting', 'same', 'secondary', 'self', 'social', 'standing', 'surgical', 'telehealth',
  'telemedicine', 'telephone', 'tertiary', 'thoracic', 'tolerated', 'transplant', 'trauma',
  'tumor', 'tumour', 'unable', 'unavailable', 'unchanged', 'uncomplicated', 'unknown',
  'unremarkable', 'unspecified', 'updated', 'urgent', 'various', 'vascular', 'verbal', 'via',
  'virtual', 'without', 'worsened', 'written', 'yes',
]);

const TRAILING_CREDENTIAL_SRC = 'M\\.?D\\.?|D\\.?O\\.?|R\\.?N\\.?|N\\.?P\\.?|P\\.?A\\.?(?:-C)?|Ph\\.?D\\.?|M\\.?B\\.?B\\.?S\\.?|M\\.?B\\.?Ch\\.?B\\.?|F\\.?R\\.?A\\.?C\\.?[SP]\\.?|D\\.?D\\.?S\\.?|D\\.?M\\.?D\\.?|D\\.?P\\.?M\\.?|Pharm\\.?D\\.?|F\\.?A\\.?C\\.?[SP]\\.?|A\\.?P\\.?R\\.?N\\.?|C\\.?R\\.?N\\.?A\\.?|B\\.?S\\.?N\\.?|M\\.?S\\.?N\\.?|L\\.?P\\.?N\\.?|M\\.?P\\.?H\\.?';
const AMBIGUOUS_BARE_CREDS = new Set(['MD', 'DO', 'RN', 'NP', 'PA']);
const AMBIGUOUS_CRED_DELIM_FOLLOWER_RE = new RegExp(
  `^(?:$|\\r?\\n|[.,;)(\\/]|-[ \\t]|\\[REDACTED_|[ \\t]+(?:$|\\r?\\n|[.,;)(\\/]|-[ \\t]|\\[REDACTED_|\\d{1,2}:\\d{2}\\b|(?:${TRAILING_CREDENTIAL_SRC})(?=\\s|$|[,;.)\\]!?:\\/-])|(?:signed|dictated|attested)\\b))`,
);
const AMBIGUOUS_CRED_VERB_FOLLOWER_RE = /^[ \t]+(?:reviewed|[Aa]ttending)\b/;
const CLINIC_HOURS_RANGE_RE = /^(\d{4})[ \t]*-[ \t]*(\d{4})$/;
const CLINIC_HOURS_FOLLOWER_RE = /^[ \t]*(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|daily|weekdays?|am|pm)\b/i;
const FOLLOWING_CREDENTIAL_RE = new RegExp(
  `^(?:,[ \\t]{0,4}|[ \\t]+(?:,[ \\t]{0,4})?)(?:${TRAILING_CREDENTIAL_SRC})(?=\\s|$|[,;.)\\]!?:\\/-])`,
);

// A bare Name field can belong to a medication, allergy, lab or device.
// Inspect only adjacent lines, with bounded lookaround even on long notes.
const PRODUCT_FIELD_RE = /^(?:(?:medications?|meds|drugs?|allerg(?:y|ies)|tests?|labs?|devices?)\s*:?$|(?:dose|dosage|route|frequency|strength|reaction|result|model|manufacturer|serial number|units?)\s*:)/i;
// Selected endings from WHO's 2024 INN Stem Book, parts II and IV
// (https://www.who.int/publications/i/item/9789240099388). Avoid -vir and
// -asvir because they also end given names. Require three letters before
// each stem except -ciclovir, which can have just one (aciclovir).
export const GENERIC_DRUG_NAME_RE = /^(?:[a-z]{3,}(?:pril|sartan|olol|vastatin|prazole|conazole|nidazole|bendazole|cillin|cycline|mycin|oxacin|xaban|platin|mab|tinib|gliptin|glutide|formin|semide|thiazide|tizide|parin|triptan|navir|tegravir|buvir|previr|amivir)|[a-z]+ciclovir)$/i;

// Preserve previously supported standalone fields for two older drugs and
// four drug/device brands. Their endings would be unsafe as general rules.
const NON_STEM_PRODUCTS = new Set(['aspirin', 'warfarin', 'lipitor', 'medtronic', 'tylenol', 'ventolin']);

function isProductName(text, labelStart, nameEnd, token) {
  const low = token.toLowerCase();
  if (COMMON_GIVEN_NAMES.has(low)) return false;
  if (GENERIC_DRUG_NAME_RE.test(token) || NON_STEM_PRODUCTS.has(low)) return true;
  const before = text.slice(Math.max(0, labelStart - 128), labelStart).trimEnd().split('\n').at(-1);
  const after = text.slice(nameEnd, nameEnd + 128).split('\n', 2)[1] ?? '';
  return PRODUCT_FIELD_RE.test(before.trim()) || PRODUCT_FIELD_RE.test(after.trim());
}

function hasSurnameEvidence(tok, hasParticle, afterText = '', allowUnlisted = false) {
  const low = stripDiacritics(tok).toLowerCase();
  if (HONORIFIC_TITLES.has(low) || SINGLE_SURNAME_CLINICAL_STOP_WORDS.has(low)) return false;
  if (tok === tok.toUpperCase() && tok.length >= 2 && CLINICAL_ALLCAPS_WORDS.has(tok)) return false;
  if (hasParticle) return true;
  if (afterText && FOLLOWING_CREDENTIAL_RE.test(afterText)) return true;
  if (COMMON_SURNAMES.has(low)) return true;
  if (SURNAME_PREFIX_SHAPE_RE.test(tok)) return true;
  const hm = SURNAME_HYPHEN_SHAPE_RE.exec(tok);
  if (hm) {
    const p1 = stripDiacritics(hm[1]).toLowerCase();
    const p2 = stripDiacritics(hm[2]).toLowerCase();
    if (!SINGLE_SURNAME_CLINICAL_STOP_WORDS.has(p1) && !SINGLE_SURNAME_CLINICAL_STOP_WORDS.has(p2)) return true;
  }
  if (SURNAME_SUFFIX_SHAPE_RE.test(tok) && !NON_SURNAME_SEN_WORDS.has(low)) return true;
  // Only explicit same-line name fields and signatures justify an unknown
  // title-case word. Exclude clinical terms, placeholders and consonant codes.
  return allowUnlisted && /^\p{Lu}\p{Ll}+$/u.test(tok) && /[aeiouy]/.test(low)
    && !CREDENTIAL_CLINICAL_STOP_WORDS.has(low)
    && !CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(low)
    && !/(?:ist|ology|therapy)$/.test(low)
    && !/^(?:afebrile|anonymous|awaiting|bethesda|detected|epic|fell|locum|medicaid|medicare|nightshift|overnight|redacted|unassigned|unclear|unconfirmed|unwell|weekend)$/.test(low);
}

function isClockTimeDateOrYearSequence(cand) {
  const groups = cand.match(/\d+/g) ?? [];
  if (groups.length === 0) return false;
  // Compact 8-digit calendar date (YYYYMMDD) or YYYYMMDD + time (e.g. "20230506 1030")
  if (groups[0].length === 8 && /^(?:19|20|21|22)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(groups[0])
    && isValidCalendarYmd(Number(groups[0].slice(0, 4)), Number(groups[0].slice(4, 6)), Number(groups[0].slice(6, 8)))) {
    if (groups.length === 1 || (groups.length === 2 && groups[1].length === 4 && Number(groups[1].slice(0, 2)) <= 23 && Number(groups[1].slice(2)) <= 59)) {
      return true;
    }
  }
  // All groups are 4-digit HHMM clock times with minutes 00/15/30/45 (e.g. "0900-1700", "0800 1700", "0900 1000 1100")
  if (groups.length >= 2 && groups.every(g => g.length === 4 && Number(g.slice(0, 2)) <= 23 && (g.slice(2) === '00' || g.slice(2) === '15' || g.slice(2) === '30' || g.slice(2) === '45'))) {
    return true;
  }
  // All groups are 4-digit years (e.g. "2023 2024", "2024 2025")
  if (groups.length >= 2 && groups.every(g => /^(?:19|20|21|22)\d{2}$/.test(g))) {
    return true;
  }
  const isDateTriple = (a, b, c) => {
    const na = Number(a);
    const nb = Number(b);
    const nc = Number(c);
    if (/^(?:19|20|21|22)\d{2}$/.test(a) && b.length <= 2 && c.length <= 2) {
      return isValidCalendarYmd(na, nb, nc) || isValidCalendarYmd(na, nc, nb);
    }
    if (/^(?:19|20|21|22)\d{2}$/.test(c) && a.length <= 2 && b.length <= 2) {
      return isValidCalendarYmd(nc, na, nb) || isValidCalendarYmd(nc, nb, na);
    }
    return false;
  };
  if (groups.length === 3 && isDateTriple(groups[0], groups[1], groups[2])) return true;
  if (groups.length === 4 && (isDateTriple(groups[0], groups[1], groups[2]) || isDateTriple(groups[1], groups[2], groups[3]))) {
    return true;
  }
  // Date followed by 2-group or 3-group clock time (e.g. "2023-05-06 09 30", "2023-05-06 09 30 00")
  if ((groups.length === 5 || groups.length === 6)
    && isDateTriple(groups[0], groups[1], groups[2])
    && groups[3].length === 2 && Number(groups[3]) <= 23
    && groups[4].length === 2 && Number(groups[4]) <= 59
    && (groups.length === 5 || (groups[5].length === 2 && Number(groups[5]) <= 59))) {
    return true;
  }
  return false;
}

function trimTrailingPhoneGroups(match) {
  let end = match.length;
  let digits = 0;
  for (let i = 0; i < end; i += 1) {
    const ch = match.charCodeAt(i);
    if (ch >= 48 && ch <= 57) digits += 1;
  }
  let trimmedGroups = 0;
  while (digits > 15 && trimmedGroups < 6) {
    let pos = end;
    let groupDigits = 0;
    while (pos > 0) {
      const ch = match.charCodeAt(pos - 1);
      if (ch >= 48 && ch <= 57) {
        groupDigits += 1;
        pos -= 1;
      } else if (ch === 40 || ch === 41 || ch === 45 || ch === 46) {
        pos -= 1;
      } else {
        break;
      }
    }
    let sepStart = pos;
    while (sepStart > 0 && (match.charCodeAt(sepStart - 1) === 32 || match.charCodeAt(sepStart - 1) === 9)) {
      sepStart -= 1;
    }
    if (sepStart === pos || sepStart === 0 || groupDigits === 0) break;
    end = sepStart;
    digits -= groupDigits;
    trimmedGroups += 1;
  }
  return { end, digits };
}

// Disjoint-branch linear-time Unicode capitalized name token (>= 2 chars; supports accented letters,
// Title-Case, ALL-CAPS, McDonald/MacArthur, O'Connor/O\u2019Connor, O\u2019Neill-Jones, Jean-Luc without ReDoS).
const NAME_TOK_SRC = "\\p{Lu}(?:\\p{Ll}[\\p{Ll}'\\u2019-]{0,20}(?:\\p{Lu}[\\p{Ll}'\\u2019-]{1,20}){0,2}|['\\u2019](?:\\p{Lu}[\\p{Ll}'\\u2019-]{1,20}(?:\\p{Lu}[\\p{Ll}'\\u2019-]{1,20})?|\\p{Lu}{2,20})|\\p{Lu}[\\p{Lu}'\\u2019-]{0,21})";

// Nobiliary and compound surname particles (e.g. "María del Río", "Jan van der Berg", "Dr. van de Berg")
const SURNAME_PARTICLE_SRC = '(?:(?:de[ \\t]+(?:la|las|los)|van[ \\t]+(?:de|der|den)|von[ \\t]+der|de|del|da|di|du|dos|das|la|le|van|von|der|den|ter|ten|al|el|ben|bin|ibn|St\\.)[ \\t]+)';

function streetAddressPattern(flags) {
  const FULL_SUFFIX_SRC = 'Street|STREET|Avenue|AVENUE|Road|ROAD|Boulevard|BOULEVARD|Lane|LANE|Drive|DRIVE|Court|COURT|Parkway|PARKWAY|Terrace|TERRACE|Circle|CIRCLE|Trail|TRAIL|Highway|HIGHWAY|Crescent|CRESCENT|Parade|PARADE';
  const INLINE_SUFFIX_SRC = 'St\\.?|ST\\.?|Ave\\.?|AVE\\.?|Rd\\.?|RD\\.?|Blvd\\.?|BLVD\\.?|Ln\\.?|LN\\.?|Dr\\.?|DR\\.?|Ct\\.?|Way|WAY|Pkwy\\.?|PKWY\\.?|Place|PLACE|Pl\\.?|PL\\.?|Ter\\.?|TER\\.?|Cir\\.?|CIR\\.?|Trl\\.?|TRL\\.?|Hwy\\.?|HWY\\.?|Cres\\.?|CRES\\.?|Close|CLOSE|Pde\\.?|PDE\\.?|Square|SQUARE|Sq\\.?|SQ\\.?';
  return new RegExp(
    `\\b\\d{1,5}[A-Za-z]?(?:-\\d{1,5}[A-Za-z]?)?[ \\t]+(?:(?:(?:N|S|E|W)\\.?|NE|NW|SE|SW|North|South|East|West|NORTH|SOUTH|EAST|WEST)[ \\t]+)?([A-Z][A-Za-z'-]{1,24}|\\d{1,3}(?:st|nd|rd|th|ST|ND|RD|TH))(?:[ \\t]+(?:[A-Z][A-Za-z'-]{1,24}|\\d{1,3}(?:st|nd|rd|th|ST|ND|RD|TH))){0,2}(?:(?:[ \\t]*\\r?\\n[ \\t]*|[ \\t]+)(${FULL_SUFFIX_SRC})|[ \\t]+(${INLINE_SUFFIX_SRC}))(?=\\s|$|[.,;)\\]])`,
    flags,
  );
}

const STREET_DOSAGE_UNITS = new Set([
  'MG', 'MCG', 'UG', 'ML', 'DL', 'CC', 'IU', 'MEQ', 'MMOL', 'UNITS', 'TABS', 'CAPS', 'BPM', 'MMHG',
]);

const CLINICAL_EPONYM_FOLLOWERS = /^[ \t]+(?:murmur|syndrome|stain|position|sign|phenomenon|triad|criteria|classification|reflex|maneuver|titer|assay)\b/i;

const MONTH_CI_NON_MAY = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const MONTH_ALL = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE_UNIT_LOOKAHEAD = '(?!\\s*(?:days?|weeks?|wks?|months?|mos?|years?|yrs?|hours?|hrs?|mins?|minutes?|times?|x\\b|mg|mcg|ug|g|ml|l|meq|mmol|iu|u|units?|tabs?|caps?|drops?|puffs?|%)\\b)';

const NON_DATE_FRACTION_PREFIX = /\b(?:titer|titre|dilution|ratio|bp|blood\s+pressure|score|grade|strength|pain|gcs|glasgow|visual\s+acuity|acuity|vision|va|os|od|ou|apgar|scale|motor|power|reflex|murmur)\s*[:#-]?\s*$/i;
const DAY_COUNT_PREFIX_RE = /\b(?:day|pod|hd)\s*$/i;
const DATE_CONTEXT_PREFIX = /\b(?:on|seen(?:\s+again)?|visit(?:ed)?|admitted|discharged|transferred|arrived|presented|referred|operated|surgery|died|born|dated?|since|from|until|through|thru|after|before|next|last|due|scheduled|performed|done|drawn|collected|checked|started|onset|recorded|taken|measured|exam|review(?:ed)?|evaluated|clinic|f\/u|follow[- ]?up)\s*[:#-]?\s*$/i;
const DIRECT_TEMP_PREFIX_RE = /\b(?:temp(?:erature)?|t|afebrile|febrile|fever|max|tmax)(?:[ \t]+(?:was|is|of|at|up[ \t]+to)[ \t]+|[ \t]*[:=#-][ \t]*|[ \t]+)$/i;
const DIRECT_VITALS_LIST_RE = /\b(?:vitals?|vs)(?:[ \t]*[:=#-][ \t]*|[ \t]+)(?:\d{1,3}(?:[./]\d{1,3})?(?:[ \t]*(?:bpm|mmhg|%|l))?[ \t]*[,;/][ \t]*){0,8}$/i;
const SNELLEN_DENOMS = new Set([5, 6, 9, 10, 12, 15, 18, 20, 24, 25, 30]);
const TITER_DENOMS = new Set([2, 4, 8, 10, 16, 20]);

function isMatchedSentenceScore(mNum, dNum, sameSentencePrefix) {
  if (dNum === 10 && mNum <= 10 && (/\b(?:pain|score|scale|apgar)\b/i.test(sameSentencePrefix) || /\b\d{1,2}\/10\b/.test(sameSentencePrefix))) {
    return true;
  }
  if ((dNum === 5 || dNum === 4) && mNum <= dNum && /\b(?:power|motor|strength|reflex|grade)\b/i.test(sameSentencePrefix)) {
    return true;
  }
  if (dNum === 15 && mNum >= 3 && mNum <= 15 && /\b(?:gcs|glasgow)\b/i.test(sameSentencePrefix)) {
    return true;
  }
  if ((mNum === 6 || mNum === 20) && SNELLEN_DENOMS.has(dNum) && /\b(?:visual\s+acuity|acuity|vision|va|snellen|od|os|ou)\b/i.test(sameSentencePrefix)) {
    return true;
  }
  if (mNum === 1 && TITER_DENOMS.has(dNum) && /\b(?:titer|titre|dilution)\b/i.test(sameSentencePrefix)) {
    return true;
  }
  return false;
}

const ALLCAPS_HONORIFIC_CLINICAL_WORDS = new Set([
  ...CLINICAL_HEADING_WORDS,
  ...CLINICAL_QUALIFIER_WORDS,
  ...NON_SURNAME_WORDS,
  'adrenal', 'angiography', 'ankle', 'aorta', 'aortic', 'arteriogram', 'artery', 'arthrogram',
  'axilla', 'biliary', 'bladder', 'bowel', 'brachial', 'brainstem', 'breast', 'breasts',
  'calcaneus', 'carotid', 'carotids', 'cerebellar', 'cerebral', 'cervix', 'cholangiogram',
  'cholangiopancreatography', 'clavicle', 'coccyx', 'colon', 'contrast', 'coronary', 'defecography',
  'dti', 'elbow', 'elastography', 'enterography', 'esophagus', 'extremities', 'extremity', 'face',
  'femur', 'fetal', 'fibula', 'finger', 'flare', 'fmri', 'forearm', 'gallbladder', 'humerus', 'iac',
  'iliac', 'jaw', 'larynx', 'lesion', 'lesions', 'mandible', 'maxilla', 'mediastinum', 'mra',
  'mrcp', 'mrv', 'myelogram', 'nasopharynx', 'orbit', 'orbits', 'ovary', 'pancreas', 'pancreatic',
  'parotid', 'patella', 'pelvis', 'penile', 'perfusion', 'perineum', 'pharynx', 'pituitary',
  'placenta', 'plaque', 'plexus', 'prostate', 'protocol', 'radius', 'rectum', 'relapse',
  'retroperitoneum', 'rib', 'ribs', 'sacroiliac', 'sacrum', 'salivary', 'scan', 'scapula',
  'screening', 'scrotum', 'sella', 'sinus', 'sinuses', 'skull', 'spectroscopy', 'spine', 'spleen',
  'sternum', 'study', 'testes', 'thigh', 'thorax', 'thumb', 'thymus', 'thyroid', 'tibia', 'tmj',
  'toe', 'tractography', 'ulna', 'ureter', 'urography', 'uterus', 'vasculature', 'vein', 'venogram',
  'venography', 'vertebra', 'wholebody',
]);

// Clinical finding/condition words that must not be redacted before a trailing credential (", MD", ", RN", ", PA")
const CREDENTIAL_CLINICAL_STOP_WORDS = new Set([
  ...SINGLE_SURNAME_CLINICAL_STOP_WORDS,
  ...ALLCAPS_HONORIFIC_CLINICAL_WORDS,
  ...COLON_CLINICAL_LABEL_WORDS,
  'air', 'apnea', 'arrest', 'as', 'atrial', 'bed', 'bedside', 'bowel', 'breath', 'breathing',
  'cancel', 'code', 'coma', 'comfort', 'complete', 'consult', 'continue', 'cough', 'creatinine',
  'crisis', 'culture', 'cyanosis', 'death', 'decrease', 'deficit', 'delirium', 'dementia',
  'diabetes', 'dialysis', 'diarrhea', 'diet', 'discomfort', 'discontinue', 'distress', 'dizziness',
  'drain', 'drainage', 'dressing', 'drip', 'dyspnea', 'edema', 'effusion', 'embolism', 'emesis', 'erythema',
  'event', 'every', 'failure', 'fall', 'fatigue', 'fecal', 'feeding', 'fibrillation', 'fluid',
  'fracture', 'full', 'gait', 'glucose', 'good', 'guarding', 'headache', 'healing', 'hematoma',
  'hemoptysis', 'hemorrhage', 'hemoglobin', 'heparin', 'hepatitis', 'hernia', 'hold', 'hypertension', 'hypotension',
  'hypoxia', 'if', 'ileus', 'incision', 'increase', 'infarction', 'infection', 'infusion', 'injury',
  'insulin', 'intact', 'intramuscular', 'intravenous', 'ischemia', 'jaundice', 'lactate', 'lesion',
  'lethargy', 'light', 'line', 'lines', 'loss', 'malaise', 'mass', 'melena', 'mellitus', 'mental',
  'monitor', 'myocardial', 'nausea', 'necrosis', 'needed', 'neuropathy', 'numbness', 'obesity',
  'obstruction', 'obtain', 'oliguria', 'once', 'onset', 'open', 'order', 'orders', 'pallor',
  'palpitations', 'palsy', 'pancreatitis', 'paralysis', 'paresis', 'perform', 'perfusion',
  'pneumonia', 'pneumothorax', 'potassium', 'precautions', 'pregnancy', 'prophylaxis', 'pruritus',
  'pulses', 'pupils', 'purpura', 'rash', 'recheck', 'recovery', 'reflux', 'repeat', 'retention',
  'return', 'rhythm', 'rigidity', 'room', 'rubor', 'sedation', 'seizure', 'seizures', 'sepsis',
  'shock', 'shortness', 'signs', 'sleep', 'sodium', 'sore', 'spasm', 'speech', 'sputum', 'start',
  'stasis', 'stenosis', 'stent', 'stool', 'stop', 'stridor', 'stroke', 'subcutaneous', 'swelling',
  'syncope', 'tachycardia', 'tachypnea', 'tenderness', 'tension', 'three', 'thrombosis', 'thrombus',
  'times', 'tinnitus', 'tissue', 'titrate', 'tone', 'tremor', 'troponin', 'tube', 'twice', 'ulcer',
  'urine', 'vertigo', 'vision', 'vitamin', 'voiding', 'vomiting', 'weakness', 'wheezing', 'wheezes', 'wound',
  'wounds',
]);

const MONTH_TO_NUM = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function stripDiacritics(str) {
  return String(str).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function isValidCalendarYmd(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const NOTE_DATE_ISO_RE = /^((?:19|20|21|22)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])(?:[T\s].*)?$/;
const NOTE_DATE_COMPACT_RE = /^((?:19|20|21|22)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/;
const NOTE_DATE_YEAR_ONLY_RE = /^((?:19|20|21|22)\d{2})$/;
const NOTE_DATE_DMY_MDY_RE = /^(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|[12]\d|3[01])[-/.]((?:19|20|21|22)\d{2})(?:[T\s].*)?$/;
const NOTE_DATE_DAY_MON_Y4_RE = new RegExp(`^(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[-/\\s]+(${MONTH_ALL})\\.?(?:[-/\\s,]+)((?:19|20|21|22)\\d{2})(?:[T\\s].*)?$`, 'i');
const NOTE_DATE_MON_DAY_Y4_RE = new RegExp(`^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s+)?(${MONTH_ALL})\\.?\\s+(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:,?\\s+|\\s+)((?:19|20|21|22)\\d{2})(?:[T\\s].*)?$`, 'i');
const NOTE_DATE_MON_Y4_RE = new RegExp(`^${MONTH_ALL}\\.?\\s+((?:19|20|21|22)\\d{2})$`, 'i');

/**
 * Extract only a 4-digit year from a structured note_date cell for Safe Harbor date redaction.
 * Returns empty string for 2-digit-year (century-ambiguous) or unparseable dates so month/day never leak.
 */
export function extractSafeNoteYear(rawValue) {
  if (rawValue === null || rawValue === undefined) return { year: '', unparsed: false };
  const s = String(rawValue).trim();
  if (!s) return { year: '', unparsed: false };

  let m = s.match(NOTE_DATE_YEAR_ONLY_RE);
  if (m) return { year: m[1], unparsed: false };

  m = s.match(NOTE_DATE_ISO_RE);
  if (m && isValidCalendarYmd(Number(m[1]), Number(m[2]), Number(m[3]))) {
    return { year: m[1], unparsed: false };
  }

  m = s.match(NOTE_DATE_COMPACT_RE);
  if (m && isValidCalendarYmd(Number(m[1]), Number(m[2]), Number(m[3]))) {
    return { year: m[1], unparsed: false };
  }

  m = s.match(NOTE_DATE_DMY_MDY_RE);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = Number(m[3]);
    if (isValidCalendarYmd(y, a, b) || isValidCalendarYmd(y, b, a)) {
      return { year: m[3], unparsed: false };
    }
  }

  m = s.match(NOTE_DATE_DAY_MON_Y4_RE);
  if (m) {
    const monNum = MONTH_TO_NUM[m[2].slice(0, 3).toLowerCase()];
    if (monNum && isValidCalendarYmd(Number(m[3]), monNum, Number(m[1]))) {
      return { year: m[3], unparsed: false };
    }
  }

  m = s.match(NOTE_DATE_MON_DAY_Y4_RE);
  if (m) {
    const monNum = MONTH_TO_NUM[m[1].slice(0, 3).toLowerCase()];
    if (monNum && isValidCalendarYmd(Number(m[3]), monNum, Number(m[2]))) {
      return { year: m[3], unparsed: false };
    }
  }

  m = s.match(NOTE_DATE_MON_Y4_RE);
  if (m) return { year: m[1], unparsed: false };

  return { year: '', unparsed: true };
}

/**
 * HIPAA Safe Harbor (45 CFR 164.514(b)(2)) clinical-text PHI detection & redaction patterns.
 * All patterns use bounded quantifiers / linear-time structure to prevent ReDoS on long notes.
 * Order matters: specific identifiers (SSN, email, URL, MRN, phone, date) run before names.
 */
const PHI_TEXT_RULES = [
  {
    id: 'ssn',
    label: 'Social Security Number',
    severity: 'HIGH',
    token: '[REDACTED_SSN]',
    // Catches 123-45-6789, 123 45 6789, and labeled undelimited SSN: 123456789 in linear time;
    // avoids tearing apart adjacent space-separated phone numbers when an unlabeled space-separated
    // 3-2-4 triple is sandwiched by digits on both sides.
    customScrub(text) {
      let matches = 0;
      const re = /\b(?:(?:SSN|Social\s+Security(?:\s+Number)?)(?:\s*[:#-]\s*|\s+)?(?!000|666|9\d\d)\d{3}(?!00)\d{2}(?!0000)\d{4}|(?!000|666|9\d\d)\d{3}([- ])(?!00)\d{2}\1(?!0000)\d{4})\b/gi;
      const out = text.replace(re, (match, sep, offset, fullStr) => {
        if (sep === ' ') {
          const before = fullStr.slice(Math.max(0, offset - 2), offset);
          const after = fullStr.slice(offset + match.length, offset + match.length + 2);
          if (/\d[ \t]$/.test(before) && /^[ \t]\d/.test(after)) return match;
        }
        matches += 1;
        return '[REDACTED_SSN]';
      });
      return { text: out, matches };
    },
  },
  {
    id: 'email',
    label: 'Email address',
    severity: 'HIGH',
    token: '[REDACTED_EMAIL]',
    fastCheck: s => s.includes('@'),
    // Bounded local & domain lengths guarantee O(N) time even on 200 KB dotted/base64 strings
    regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g,
  },
  {
    id: 'url_ip',
    label: 'URL or IP address',
    severity: 'MEDIUM',
    token: '[REDACTED_URL]',
    fastCheck: s => s.includes('://') || s.includes('www.') || s.includes('WWW.') || /\d\.\d/.test(s),
    regex: /(?:https?:\/\/[^\s,;)]{1,256}|\bwww\.[A-Za-z0-9.-]{1,200}\.[A-Za-z]{2,24}(?:\/[^\s,;)]{0,200})?|(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.]))/gi,
  },
  {
    id: 'mrn_account',
    label: 'MRN / medical record or account ID',
    severity: 'HIGH',
    token: '[REDACTED_MRN]',
    // Direct labels (MRN, MR#, Patient/Pt/Member/Subject/Person ID, Account, Acct) redact without unit exclusion;
    // general labels (Medical Record, Case, Visit, Claim, Hospital, Unit, FIN, HAR, NHS, etc.) only exclude plain
    // 1..4-digit numbers followed by clinical units (with \b) or "of <n>", and 4-digit years without punctuation.
    // Supports direct attachment after No./Num./Number/ID/#, single newlines, and up to two blank lines for
    // standalone >=5-char / >=4-digit non-date IDs, all in linear time.
    customScrub(text) {
      let count = 0;
      const ISO_OR_SLASH_DATE_RE = /^(?:(?:19|20|21|22)\d{2}[-/](?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:(?:19|20|21|22)\d{2}|\d{2})|(?:1[3-9]|2\d|3[01])[-/](?:0?[1-9]|1[0-2])[-/](?:(?:19|20|21|22)\d{2}|\d{2}))$/;
      const DIRECT_LABEL_RE = /^(?:MRN\b|MR#|MR(?=[ \t]*(?:\r?\n[ \t]*)?[*_]{0,2}[:#-])|(?:Patient|Pt\.?|Member|Subject|Person)(?:[ \t_-]*|[ \t]*\r?\n[ \t]*)ID\b|(?:Acct\.?|Account)\b)/i;
      const SHORT_ACRONYM_YEAR_RE = /^(?:FIN|CSN|HAR|MPI|EMPI|URN|NHI|NHS)[ \t]+(?:19|20)\d{2}$/i;
      const MED_REC_YEAR_RANGE_RE = /^Med(?:ical)?\.?[ \t]+Rec(?:ord)?\.?[ \t]+(?:19|20)\d{2}-(?:19|20)\d{2}$/i;
      const GENERAL_UNIT_AFTER_RE = /^[ \t]*(?:(?:ml|mg|mcg|ug|g|l|cells?|beds?|bpm|mmhg)\b|%|of[ \t]+\d)/i;

      // 1: Directly attached IDs (MRN1234567, MRNAB12345, MRN No.1234567, Acct No.1234567, Case No.1234567,
      //    Claim No.AB12345, Unit No.123456, Account123456, PatientIDAB12345, PtIDAB12345, Patient ID1234567,
      //    Medical Record2884795, Medical RecordAB772361, Med Rec2884795, CSN82097470, FIN12345678)
      const attachedMrnRe = /\b(?:MRN(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|MR[ \t]*#|Med(?:ical)?\.?[ \t]*Rec(?:ord)?\.?[ \t]*(?:Number|Num\.?|No\.?|#)|(?:Patient|Pt\.?|Member|Subject|Person)(?:[ \t_-]*|[ \t]*\r?\n[ \t]*)ID[ \t]*(?:Number|Num\.?|No\.?|#)|(?:Patient|Hospital|Chart|Unit|Medical|Health[ \t]+Record|Record|Case|Visit|Encounter|Claim|Policy|Beneficiary)(?:[ \t]+|[ \t]*\r?\n[ \t]*)(?:Number|Num\.?|No\.?|#)|(?:Acct\.?|Account)(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|(?:FIN|CSN|HAR|MPI|EMPI|URN|NHI|NHS)[ \t]*(?:Number|Num\.?|No\.?|#))(?=[A-Z0-9-]{4,20}\b)(?=[A-Z0-9-]{0,19}\d)[A-Z0-9-]{4,20}\b|\b(?:(?:Patient|Pt\.?|Member|Subject|Person)(?:[ \t_-]*|[ \t]*\r?\n[ \t]*)ID|(?:Med(?:ical)?\.?[ \t]*Rec(?:ord)?\.?|Hospital|Chart|Unit|Medical|Health[ \t]+Record|Record|Case|Visit|Encounter|Claim|Policy|Beneficiary|Acct\.?|Account)(?:[ \t]+|[ \t]*\r?\n[ \t]*)ID)(?=(?:\d|[A-Z]{1,4}\d{3,}))(?=[A-Z0-9-]{4,20}\b)(?=[A-Z0-9-]{0,19}\d)[A-Z0-9-]{4,20}\b/gi;
      let out = text.replace(attachedMrnRe, () => {
        count += 1;
        return '[REDACTED_MRN]';
      });
      const attachedMedRecRe = /\bMed(?:ical)?\.?[ \t]*Rec(?:ord)?\.?([A-Z0-9-]{5,20})\b/gi;
      out = out.replace(attachedMedRecRe, (match, idVal) => {
        if ((idVal.match(/\d/g) ?? []).length < 4) return match;
        count += 1;
        return '[REDACTED_MRN]';
      });
      const attachedAcronymRe = /\b(?:CSN|FIN|HAR|EMPI|MPI|NHS|NHI|URN)\d{6,16}\b/g;
      out = out.replace(attachedAcronymRe, () => {
        count += 1;
        return '[REDACTED_MRN]';
      });

      // 2: Labeled IDs with punctuation or single-newline/whitespace separator
      const labeledMrnRe = /\b(MRN(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|MR(?:#|(?=[ \t]*(?:\r?\n[ \t]*)?[*_]{0,2}[:#-]))|Med(?:ical)?\.?[ \t]*Rec(?:ord)?\.?(?:[ \t]*(?:ID|Number|Num\.?|No\.?|#))?|(?:Patient|Pt\.?|Member|Subject|Person)(?:[ \t_-]*|[ \t]*\r?\n[ \t]*)ID(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|(?:Patient|Hospital|Chart|Unit|Medical|Health[ \t]+Record|Record|Case|Visit|Encounter|Claim|Policy|Beneficiary)(?:[ \t]+|[ \t]*\r?\n[ \t]*)(?:ID|Number|Num\.?|No\.?|#)|(?:Acct\.?|Account)(?:[ \t]*(?:ID|Number|Num\.?|No\.?|#))?|(?:FIN|CSN|HAR|MPI|EMPI|URN|NHI|NHS)(?:[ \t]*(?:Number|Num\.?|No\.?|#))?)(?:(?:[ \t]{1,4}is)?[ \t]*(?:\r?\n[ \t]*)?[*_]{0,2}[:#-]{1,2}[*_]{0,2}[ \t]*(?:\r?\n[ \t]*)?[*_]{0,2}|(?:[ \t]*\r?\n[ \t]*|[ \t]+)(?:is(?:[ \t]*\r?\n[ \t]*|[ \t]+))?[*_]{0,2})((?=[A-Z0-9-]{4,20}\b)(?=[A-Z0-9-]{0,19}\d)[A-Z0-9-]{4,20})\b/gi;
      out = out.replace(labeledMrnRe, (match, label, idVal, offset, fullStr) => {
        const isDirect = DIRECT_LABEL_RE.test(label);
        if (!isDirect) {
          if (SHORT_ACRONYM_YEAR_RE.test(match) || MED_REC_YEAR_RANGE_RE.test(match)) return match;
          if (/^\d{1,4}$/.test(idVal)) {
            const after = fullStr.slice(offset + match.length, offset + match.length + 24);
            if (GENERAL_UNIT_AFTER_RE.test(after)) return match;
          }
        }
        count += 1;
        return '[REDACTED_MRN]';
      });

      // 3: Up to two blank lines (2..3 newlines) between label and a standalone >=5-char, >=4-digit non-date ID
      const blankLineMrnRe = /\b(?:MRN(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|MR[ \t]*#|Med(?:ical)?\.?[ \t]*Rec(?:ord)?\.?(?:[ \t]*(?:ID|Number|Num\.?|No\.?|#))?|(?:Patient|Pt\.?|Member|Subject|Person)(?:[ \t_-]*|[ \t]*\r?\n[ \t]*)ID(?:[ \t]*(?:Number|Num\.?|No\.?|#))?|(?:Patient|Hospital|Chart|Unit|Medical|Health[ \t]+Record|Record|Case|Visit|Encounter|Claim|Policy|Beneficiary)(?:[ \t]+|[ \t]*\r?\n[ \t]*)(?:ID|Number|Num\.?|No\.?|#)|(?:Acct\.?|Account)(?:[ \t]*(?:ID|Number|Num\.?|No\.?|#))?|(?:FIN|CSN|HAR|MPI|EMPI|URN|NHI|NHS)(?:[ \t]*(?:Number|Num\.?|No\.?|#))?)(?:[ \t]*[*_]{0,2}[:#-]{1,2}[*_]{0,2}[ \t]*|[ \t]*[*_]{0,2})\r?\n(?:[ \t]*\r?\n){1,2}[ \t]*[*_]{0,2}([A-Z0-9-]{5,20})\b/gi;
      out = out.replace(blankLineMrnRe, (match, idVal) => {
        if (ISO_OR_SLASH_DATE_RE.test(idVal)) return match;
        const digitCount = (idVal.match(/\d/g) ?? []).length;
        if (digitCount < 4) return match;
        count += 1;
        return '[REDACTED_MRN]';
      });

      return { text: out, matches: count };
    },
  },
  {
    id: 'phone_fax',
    label: 'Phone or fax number',
    severity: 'HIGH',
    token: '[REDACTED_PHONE]',
    customScrub(text) {
      let count = 0;
      // 1a: Compact E.164 international numbers (+442079460958) with 8..15 digits
      const compactIntlRe = /(?<![\dA-Za-z])\+[1-9]\d{7,14}(?!\d)/g;
      let out = text.replace(compactIntlRe, () => {
        count += 1;
        return '[REDACTED_PHONE]';
      });
      // 1b: Space/hyphen/dot/mixed international E.164-style numbers (+44 20 7946 0958, +33-6-45-67-89-01,
      // +33.6.12.34.56.78, +44 20.7946.0958, +44.20.7946 0958, +44    20 7946 0958, +44 7911 123456/office,
      // +44 (0)20 7946 0958, +1 212 555 0123). Per-group lookaheads preserve trailing calendar dates,
      // decimals ("37.5 C"), ratios ("120/80 mmHg"), percentages ("98 %"), and clinical units ("2 L oxygen",
      // "5 units insulin", "5 g IV", "10 minutes", "98 bpm").
      const PHONE_GROUP_SPACE_GUARD = '(?!(?:\\d{4}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\\d|3[01])|(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\\d|3[01])[-/](?:19|20|21|22)\\d{2}|(?:1[3-9]|2\\d|3[01])[-/](?:0?[1-9]|1[0-2])[-/](?:19|20|21|22)\\d{2}|(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\\d|3[01])[-/.]\\d{2}(?![\\d.-])|(?:1[3-9]|2\\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.]\\d{2}(?![\\d.-])|\\d{1,2}:\\d{2}|\\d{1,3}[ \\t]*(?:[lcfgu]|bpm|mmhg|mg|mcg|ug|ml|kg|lb|cm|mm|units?|tabs?|tablets?|caps?|puffs?|drops?|doses?|meq|mmol|iu|cc|dl|hrs?|hours?|mins?|minutes?|secs?|seconds?|days?|wks?|weeks?|mos?|months?|yrs?|years?))\\b|\\d{1,3}[ \\t]*[%°]|\\d{1,3}\\.\\d{1,2}(?![.\\d]))';
      const PHONE_GROUP_PUNCT_GUARD = '(?!(?:\\d{4}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\\d|3[01])|(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\\d|3[01])[-/](?:19|20|21|22)\\d{2}|(?:1[3-9]|2\\d|3[01])[-/](?:0?[1-9]|1[0-2])[-/](?:19|20|21|22)\\d{2})\\b)';
      const intlPhoneRe = new RegExp(
        `(?<![\\dA-Za-z])\\+[1-9]\\d{0,2}(?:(?:[ \\t]+${PHONE_GROUP_SPACE_GUARD}|[-.]+${PHONE_GROUP_PUNCT_GUARD})(?:\\(0\\)\\d{1,6}|\\(?\\d{1,8}\\)?)(?!\\d|\\/\\d|:\\d)){2,6}(?!\\d)`,
        'gi',
      );
      out = out.replace(intlPhoneRe, match => {
        const { end, digits } = trimTrailingPhoneGroups(match);
        const prefix = match.slice(0, end);
        const minDigits = prefix.includes('.') ? 8 : 7;
        if (digits < minDigits || digits > 15 || !/\d{2}/.test(prefix)) return match;
        count += 1;
        return `[REDACTED_PHONE]${match.slice(end)}`;
      });
      // 2: Non-US parenthesized area code numbers ((07) 3365 1111, (020) 7946 0958, (02) 9876-5432)
      const nonUsParenRe = /(?<!\d)\(0\d{1,4}\)[-.\s]?\d{3,4}[-.\s]\d{3,4}(?!\d)/g;
      out = out.replace(nonUsParenRe, match => {
        const digits = match.replace(/\D/g, '').length;
        if (digits < 8 || digits > 13) return match;
        count += 1;
        return '[REDACTED_PHONE]';
      });
      // 2b: Unambiguous 10-digit US/North American numbers run BEFORE labeled national phones so adjacent
      // space-separated numbers ("Phone: 212 555 0100 646 555 0199") and trailing dates/times ("212-555-0100 12-5-23",
      // "212-555-0100 09:30") are never merged or partially consumed, while 7-digit local numbers stay after step 3
      // so leading non-US area codes ("Mobile 0491 570-1567") are redacted as a single number.
      const usTenDigitRe = /(?<!\d)(?:(?:\+?1[-.\s]?)?(?:\(\d{3}\)[-.\s]?|\d{3}[-.\s])\d{3}[-.\s]\d{4}|[2-9]\d{9})(?!\d)/gi;
      out = out.replace(usTenDigitRe, () => {
        count += 1;
        return '[REDACTED_PHONE]';
      });
      // 3: Explicitly labeled national phone numbers without "+" (e.g. "Phone: 07 5550 1234", "Tel 030 5550123",
      // "Mobile 0491 570 156", "Phone (home): 07 5550 1234", "Tel: 089 / 4400 0123", "Tel: 07 5550 1234 / 0491 570 156").
      // Uses a bounded pointer scan after the label so whitespace runs stay strictly O(N).
      const phoneLabelRe = /\b(Phone[ \t]+\d+(?=[ \t]*:)|(?:M|T|W|H|Work|Home|Office)(?=[ \t]*:)|(?:Phone|Tel(?:ephone|efon)?\.?|Mobile|Mob\.?|Cell|Fax|Pager|Beeper|Ext(?:ension|\.)?|Ph\.?|Callback|Direct[ \t]+(?:Line|Phone|Tel\.?)|Contact)(?:[ \t]+(?:Phone|Number|Num\.?|No\.?|#))?|Call)(?=[ \t:#/=(;-])/gi;
      const STRONG_PHONE_LABEL_RE = /^(?:M|T|W|H|Work|Home|Office|Phone|Tel(?:ephone|efon)?\.?|Mobile|Mob\.?|Fax|Pager)\b/i;
      const BRACKET_TAG_RE = /^\([A-Za-z-]{1,16}\)/;
      const NEXT_NAT_PHONE_GUARD = '(?!0\\d{1,4}[ \\t]+(?:\\d{3,4}[ \\t]+\\d{3,4}|\\d{5,8})\\b|\\(0\\d{1,4}\\))';
      const labeledNationalRe = new RegExp(
        `^(?:\\(0\\d{1,4}\\)(?:[ \\t]*${PHONE_GROUP_SPACE_GUARD}|[-.]+${PHONE_GROUP_PUNCT_GUARD})\\d{3,8}(?!\\d|\\/\\d|:\\d)|0\\d{1,4}[ \\t]*\\/[ \\t]*\\d{3,9}(?!\\d|\\/\\d|:\\d)|\\d{2,14}(?!\\d|\\/\\d|:\\d))(?:(?:[ \\t]+${NEXT_NAT_PHONE_GUARD}${PHONE_GROUP_SPACE_GUARD}|[-.]+${PHONE_GROUP_PUNCT_GUARD})\\d{2,8}(?!\\d|\\/\\d|:\\d)){0,5}(?!\\d)`,
        'i',
      );
      const CALENDAR_DATE_ONLY_RE = /^(?:(?:19|20|21|22)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:(?:19|20|21|22)\d{2}|\d{2})|(?:1[3-9]|2\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:(?:19|20|21|22)\d{2}|\d{2}))$/;
      const LABELED_PHONE_UNIT_AFTER_RE = /^[ \t]*(?:degrees?|cells?|n\u00b7?m|ml|ul|µl|mg|mcg|ug|g|l|m|cm|mm|kg|lb|bpm|mmhg|%|units?|iu|meq|mmol|cc|dl|pages?|reps?|steps?|metres?|meters?|feet|ft|yards?|yds?|laps?|hrs?|hours?|mins?|minutes?|secs?|seconds?|days?|wks?|weeks?|mos?|months?|yrs?|years?|weekdays?)\b|^[ \t]*(?:°|\/[a-zA-Z]*[lL]\b)/i;
      const SECOND_PHONE_SEP_RE = /^(?:[/,][ \t]*|[ \t]+(?:[/,][ \t]*|(?:or|and)[ \t]+)?)/i;

      // Leave the house number for the street pass, even when an adjacent
      // phone and house number look like one grouped phone number.
      const streetAt = streetAddressPattern('y');
      const beforeStreet = (start, length) => {
        const house = /(?:^|[ \t]+)(\d{1,5}(?:-\d{1,5})?)$/.exec(out.slice(start, start + length));
        if (!house) return length;
        streetAt.lastIndex = start + length - house[1].length;
        const street = streetAt.exec(out);
        return street && !STREET_DOSAGE_UNITS.has(street[1].toUpperCase()) ? house.index : length;
      };

      const matchLabeledNationalAt = (startPos, isStrongColon, { requireZeroNine = false } = {}) => {
        const firstCh = out[startPos];
        if (!(firstCh >= '0' && firstCh <= '9') && !(firstCh === '(' && out[startPos + 1] === '0')) return 0;
        const slice = out.slice(startPos, startPos + 44);
        const nm = labeledNationalRe.exec(slice);
        if (!nm) return 0;
        const { end, digits } = trimTrailingPhoneGroups(nm[0]);
        const cand = nm[0].slice(0, end);
        const startsZero = cand.startsWith('0') || cand.startsWith('(0');
        if (isStrongColon && !requireZeroNine) {
          const minDigits = startsZero ? (cand.includes('.') ? 8 : 7) : 8;
          if (digits < minDigits || digits > 15) return 0;
        } else {
          if (!startsZero || digits < 9 || digits > 15) return 0;
        }
        if (CALENDAR_DATE_ONLY_RE.test(cand) || isClockTimeDateOrYearSequence(cand)) return 0;
        const afterCand = out.slice(startPos + end, startPos + end + 24);
        const hm = CLINIC_HOURS_RANGE_RE.exec(cand);
        if (hm) {
          const h1 = Number(hm[1].slice(0, 2));
          const m1 = Number(hm[1].slice(2));
          const h2 = Number(hm[2].slice(0, 2));
          const m2 = Number(hm[2].slice(2));
          if (h1 <= 23 && m1 <= 59 && h2 <= 23 && m2 <= 59 && (h1 * 60 + m1) < (h2 * 60 + m2)
            && CLINIC_HOURS_FOLLOWER_RE.test(afterCand)) {
            return 0;
          }
        }
        if (LABELED_PHONE_UNIT_AFTER_RE.test(afterCand)) return 0;
        return beforeStreet(startPos, end);
      };

      {
        const chunks = [];
        let cursor = 0;
        let lm;
        while ((lm = phoneLabelRe.exec(out)) !== null) {
          const labelWord = lm[1];
          if (labelWord === 'pH') continue;
          let pos = lm.index + lm[0].length;
          while (pos < out.length && (out[pos] === ' ' || out[pos] === '\t')) pos += 1;
          // Allow one optional bracketed word between label and separator/number ("Phone (home): ...", "Phone (mobile) ...")
          if (out[pos] === '(') {
            const bm = BRACKET_TAG_RE.exec(out.slice(pos, pos + 20));
            if (bm) {
              pos += bm[0].length;
              while (pos < out.length && (out[pos] === ' ' || out[pos] === '\t')) pos += 1;
            }
          }
          let hasColonOrHash = false;
          let hasPunct = false;
          const sepCh = out[pos];
          if (sepCh === ':' || sepCh === '#' || sepCh === '-' || sepCh === '/' || sepCh === '=' || sepCh === ';') {
            hasPunct = true;
            hasColonOrHash = sepCh === ':' || sepCh === '#';
            pos += 1;
            while (pos < out.length && (out[pos] === ' ' || out[pos] === '\t')) pos += 1;
            if (sepCh !== '/' && sepCh !== ';') {
              if (out[pos] === '\r' && out[pos + 1] === '\n') pos += 2;
              else if (out[pos] === '\n') pos += 1;
              while (pos < out.length && (out[pos] === ' ' || out[pos] === '\t')) pos += 1;
            }
          } else if (/^is(?=[ \t])/i.test(out.slice(pos, pos + 4))) {
            pos += 2;
            while (pos < out.length && (out[pos] === ' ' || out[pos] === '\t')) pos += 1;
          }
          if (pos === lm.index + lm[0].length && !hasPunct) continue;
          const isStrongColon = STRONG_PHONE_LABEL_RE.test(labelWord) && hasColonOrHash;

          let matchedAny = false;
          if (out.startsWith('[REDACTED_PHONE]', pos)) {
            chunks.push(out.slice(cursor, pos + '[REDACTED_PHONE]'.length));
            cursor = pos + '[REDACTED_PHONE]'.length;
            matchedAny = true;
          } else {
            // Short pagers start at three digits and stop below the national
            // phone minimum. For "extension", exclude three-digit joint angles.
            const shortLabel = /^(?:Pager|Beeper)\b/i.test(labelWord)
              || (/^Ext(?:ension)?\b/i.test(labelWord) && /^\d{4}/.test(out.slice(pos, pos + 4)));
            const pager = shortLabel
              ? /^\d{3,7}(?!\w|[-/:.]?\d)(?![ \t]*[-/:\d])/.exec(out.slice(pos, pos + 44))
              : null;
            const firstLen = pager && !LABELED_PHONE_UNIT_AFTER_RE.test(out.slice(pos + pager[0].length, pos + 44))
              ? beforeStreet(pos, pager[0].length)
              : matchLabeledNationalAt(pos, isStrongColon);
            if (firstLen > 0) {
              chunks.push(out.slice(cursor, pos), '[REDACTED_PHONE]');
              cursor = pos + firstLen;
              count += 1;
              matchedAny = true;
            }
          }
          if (matchedAny) {
            // Also redact up to 3 follow-on numbers separated by "/", ",", "or", "and", or space (for zero-start >=9-digit numbers)
            for (let extra = 0; extra < 3; extra += 1) {
              const sepMatch = SECOND_PHONE_SEP_RE.exec(out.slice(cursor, cursor + 12));
              if (!sepMatch) break;
              const nextStart = cursor + sepMatch[0].length;
              if (out.startsWith('[REDACTED_PHONE]', nextStart)) {
                chunks.push(out.slice(cursor, nextStart + '[REDACTED_PHONE]'.length));
                cursor = nextStart + '[REDACTED_PHONE]'.length;
                continue;
              }
              const isBareSpace = /^[ \t]+$/.test(sepMatch[0]);
              const nextLen = matchLabeledNationalAt(nextStart, isStrongColon, { requireZeroNine: isBareSpace });
              if (nextLen <= 0) break;
              chunks.push(out.slice(cursor, nextStart), '[REDACTED_PHONE]');
              cursor = nextStart + nextLen;
              count += 1;
            }
            phoneLabelRe.lastIndex = cursor;
          } else if (pos > phoneLabelRe.lastIndex) {
            phoneLabelRe.lastIndex = pos;
          }
        }
        if (chunks.length) {
          chunks.push(out.slice(cursor));
          out = chunks.join('');
        }
      }
      // 4: 7-digit US local numbers (excluding ranges like "250-1000 mL" or "Lot 345-6789A")
      const usLocalPhoneRe = /(?<!\d)(?<!-)[2-9]\d{2}-\d{4}(?![-\w])(?!\s*(?:ml|mg|mcg|ug|g|l|cc|units?|iu)\b)(?!\d)/gi;
      out = out.replace(usLocalPhoneRe, () => {
        count += 1;
        return '[REDACTED_PHONE]';
      });
      return { text: out, matches: count };
    },
  },
  {
    id: 'date_full',
    label: 'Calendar date (month/day)',
    severity: 'MEDIUM',
    token: '[REDACTED_DATE]',
    customScrub(text) {
      let count = 0;
      // 1-4: Unambiguous numeric calendar dates (ISO with -/./, ISO datetime, MDY/DMY with -/./, 2-digit year variants, including shifted 21xx/22xx years)
      const numericDateRe = new RegExp(
        '(?:'
        + '(?<!(?:\\d|\\d\\.))(?:19|20|21|22)\\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\\d|3[01])(?:[T ]\\d{2}:\\d{2}(?::\\d{2})?(?:Z|[+-]\\d{2}:?\\d{2})?)?(?!(?:\\d|\\.\\d))'
        + '|(?<!(?:\\d|\\d\\.))(?:(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\\d|3[01])|(?:1[3-9]|2\\d|3[01])[-/.](?:0?[1-9]|1[0-2]))[-/.](?:19|20|21|22)\\d{2}(?!(?:\\d|\\.\\d))'
        + '|(?<!(?:\\d|\\d\\.))(?:(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\\d|3[01])|(?:1[3-9]|2\\d|3[01])[-/](?:0?[1-9]|1[0-2]))[-/]\\d{2}\\b' + DATE_UNIT_LOOKAHEAD
        + '|(?<!(?:\\d|\\d\\.))(?:(?:0[1-9]|1[0-2])\\.(?:0[1-9]|[12]\\d|3[01])|(?:1[3-9]|2\\d|3[01])\\.(?:0[1-9]|1[0-2]))\\.\\d{2}(?!(?:\\d|\\.\\d))' + DATE_UNIT_LOOKAHEAD
        + ')',
        'gi',
      );
      let out = text.replace(numericDateRe, () => {
        count += 1;
        return '[REDACTED_DATE]';
      });
      // 4b: Single-digit dotted 2-digit-year dates (e.g. "discharged 5.3.23") only after explicit date context
      const ctxDotShortRe = new RegExp(
        '(?<!(?:\\d|\\d\\.))(?:(?:0?[1-9]|1[0-2])\\.(?:0?[1-9]|[12]\\d|3[01])|(?:1[3-9]|2\\d|3[01])\\.(?:0?[1-9]|1[0-2]))\\.\\d{2}(?!(?:\\d|\\.\\d))' + DATE_UNIT_LOOKAHEAD,
        'gi',
      );
      out = out.replace(ctxDotShortRe, (match, offset, fullStr) => {
        const prefix = fullStr.slice(Math.max(0, offset - 28), offset);
        if (!DATE_CONTEXT_PREFIX.test(prefix)) return match;
        count += 1;
        return '[REDACTED_DATE]';
      });
      // 5: Compact YYYYMMDD (validated calendar date, including shifted 21xx/22xx years)
      const compactYmdRe = /(?<!\d)((?:19|20|21|22)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g;
      out = out.replace(compactYmdRe, (match, y, mo, d) => {
        if (!isValidCalendarYmd(Number(y), Number(mo), Number(d))) return match;
        count += 1;
        return '[REDACTED_DATE]';
      });
      // 6: Named-month dates with year (case-insensitive; supports 2-digit & 4-digit years, e.g. 15-Mar-23, march 15, 2023, January 2023)
      const namedWithYearRe = new RegExp(
        '(?:'
        + `\\b(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[\\s-]+${MONTH_ALL}\\.?(?:[\\s,-]+(?:(?:19|20|21|22)\\d{2}|\\d{2}))\\b`
        + `|\\b${MONTH_ALL}\\.?\\s+(?:(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?,?\\s+(?:(?:19|20|21|22)\\d{2}|\\d{2})|(?:19|20|21|22)\\d{2})\\b`
        + ')',
        'gi',
      );
      out = out.replace(namedWithYearRe, () => {
        count += 1;
        return '[REDACTED_DATE]';
      });
      // 7: Yearless Day-Month and Month-Day (case-insensitive for non-May months; unit lookahead applies ONLY to
      // lowercase modal "may" so dates like "Feb 5 L knee", "May 7 g tube", "Jan 13 days", "Sept 9 U/S" are redacted)
      const yearlessDayMonthRe = new RegExp(`\\b(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[\\s-]+${MONTH_CI_NON_MAY}\\.?\\b`, 'gi');
      out = out.replace(yearlessDayMonthRe, (match, offset, fullStr) => {
        const prefix = fullStr.slice(Math.max(0, offset - 20), offset);
        if (/^\d{1,2}\s+[a-z]{3}$/.test(match) && DAY_COUNT_PREFIX_RE.test(prefix)) return match;
        count += 1;
        return '[REDACTED_DATE]';
      });
      const yearlessMonthDayRe = new RegExp(
        `\\b${MONTH_CI_NON_MAY}\\.?\\s+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?\\b`,
        'gi',
      );
      out = out.replace(yearlessMonthDayRe, () => {
        count += 1;
        return '[REDACTED_DATE]';
      });
      const yearlessMayRe = new RegExp(
        '(?:'
        + '\\b(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:[\\s-]+(?:May|MAY)|-[Mm][Aa][Yy])\\b'
        + '|\\b(?:May|MAY)\\s+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?\\b'
        + `|\\bmay\\s+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)\\b${DATE_UNIT_LOOKAHEAD}`
        + ')',
        'g',
      );
      out = out.replace(yearlessMayRe, () => {
        count += 1;
        return '[REDACTED_DATE]';
      });
      // 8: Short numeric M/D (e.g. 3/15, 03/05, or date-context "Seen again 3/5", "Seen on 3/5 and 3/6") — exclude direct-prefix
      // clinical fractions, dosage units ("On 1/2 tablet daily") and shape-matched scores in the same sentence.
      const shortMdRe = /(?<![\d/])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?![\d/])(?!\s*(?:mg|mcg|ug|g|ml|l|mmhg|hz|bpm|%|of|murmur|strength|pain|motor|power|reflex|tablets?|tabs?|caps?(?:ules?)?|pills?|cups?|tsp|tbsp|oz|scoops?|puffs?|drops?|lozenges?|patches?|vials?|doses?|ampoules?|ampules?|syringes?|packs?|bottles?|units?|liters?|litres?|gallons?|normal[ \t]+saline|ns|saline|patients?)\b)/gi;
      const dateConjRe = /^[ \t]*(?:,[ \t]*(?:and|or)[ \t]*|(?:,|and|or|to|thru|through|until|-|–|&)[ \t]*)$/i;
      const priorRedactedDateConjRe = /\[REDACTED_DATE\][ \t]*(?:,[ \t]*(?:and|or)[ \t]*|(?:,|and|or|to|thru|through|until|-|–|&)[ \t]*)$/i;
      let lastRedactedEnd = -1;
      out = out.replace(shortMdRe, (match, mStr, dStr, offset, fullStr) => {
        const prefix = fullStr.slice(Math.max(0, offset - 28), offset);
        if (NON_DATE_FRACTION_PREFIX.test(prefix)) return match;
        const monthNum = Number(mStr);
        const dayNum = Number(dStr);
        const zeroPadded = mStr.startsWith('0') || dStr.startsWith('0');
        const coordinatedWithPriorDate = (
          lastRedactedEnd >= 0
          && offset - lastRedactedEnd <= 16
          && dateConjRe.test(fullStr.slice(lastRedactedEnd, offset))
        ) || priorRedactedDateConjRe.test(prefix);
        const hasDateContext = DATE_CONTEXT_PREFIX.test(prefix) || coordinatedWithPriorDate;
        if (!zeroPadded && !hasDateContext) {
          const sentWindow = fullStr.slice(Math.max(0, offset - 64), offset);
          const lastBreak = Math.max(sentWindow.lastIndexOf('.'), sentWindow.lastIndexOf(';'), sentWindow.lastIndexOf('\n'), sentWindow.lastIndexOf('\r'));
          const sameSentencePrefix = lastBreak >= 0 ? sentWindow.slice(lastBreak + 1) : sentWindow;
          if (isMatchedSentenceScore(monthNum, dayNum, sameSentencePrefix)) return match;
        }
        if (dayNum <= 10 && !zeroPadded && !hasDateContext) {
          return match;
        }
        lastRedactedEnd = offset + match.length;
        count += 1;
        return '[REDACTED_DATE]';
      });
      return { text: out, matches: count };
    },
  },
  {
    id: 'age_over_89',
    label: 'Age > 89 years',
    severity: 'HIGH',
    token: '[REDACTED_AGE_90+]',
    customScrub(text) {
      let count = 0;
      // 1: Explicit age > 89 phrasing ("92-year-old", "102-year-old", "Age: 95", "Age92", "Age:\n92", "92\nyears old", "92    years old", "97 y.o F", "92 female")
      // Disjoint whitespace branches prevent quadratic backtracking; (?<![.\d°/]) guards BP fractions like "BP 120/90 male".
      const explicitAgeRe = /\bage(?:d)?(?:\s*[:#-]\s*|\s+(?:of\s+)?)?(?:9\d|1[01]\d)\b|(?<![.\d°/])\b(?:9\d|1[01]\d)(?:[\s-]*(?:years?(?:[\s-]*old)?|yrs?\.?(?:[\s-]*old)?|y\/o|y\.o\.?|yo)(?=\s|$|[,;.)\]])|[\s-]*(?:male|female|man|woman)\b)/gi;
      let out = text.replace(explicitAgeRe, () => {
        count += 1;
        return '[REDACTED_AGE_90+]';
      });
      // 2: Compact age+sex shorthand ("92F", "92f", "95M", "92 F", "95 M") — exclude BP fractions ("BP 130/95 M"),
      // lowercase meter distances ("walked 100m"), and Fahrenheit temperatures after temp/vitals headers ("Vitals: 98 F", "Temp 99F").
      const ageSexRe = /(?<![.\d°/])\b(?:9\d|1[01]\d)[ \t-]?[MFf]\b/g;
      out = out.replace(ageSexRe, (match, offset, fullStr) => {
        if (match.endsWith('F') || match.endsWith('f')) {
          const phraseWindow = fullStr.slice(Math.max(0, offset - 48), offset);
          const lastBreak = Math.max(phraseWindow.lastIndexOf('.'), phraseWindow.lastIndexOf(';'), phraseWindow.lastIndexOf('\n'), phraseWindow.lastIndexOf('\r'));
          const sameClause = lastBreak >= 0 ? phraseWindow.slice(lastBreak + 1) : phraseWindow;
          if (DIRECT_TEMP_PREFIX_RE.test(sameClause) || DIRECT_VITALS_LIST_RE.test(sameClause)) return match;
        }
        count += 1;
        return '[REDACTED_AGE_90+]';
      });
      return { text: out, matches: count };
    },
  },
  {
    id: 'zip_code',
    label: 'US 5/9-digit ZIP code',
    severity: 'MEDIUM',
    token: '[REDACTED_ZIP]',
    regex: /\b(?:ZIP(?:\s*code)?(?:\s*[:#-]\s*|\s+)?\d{5}(?:-\d{4})?|(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s+\d{5}(?:-\d{4})?)\b/g,
  },
  {
    id: 'street_address',
    label: 'Street address',
    severity: 'HIGH',
    token: '[REDACTED_ADDRESS]',
    customScrub(text, opts = {}) {
      let count = 0;
      // 1: PO Box / GPO Box / Locked Bag / Private Bag postal addresses
      const poBoxRe = /\b(?:G?P\.?\s*O\.?\s*Box|Locked\s+Bag|Private\s+Bag)\s+[A-Z0-9-]{1,10}\b/gi;
      let out = text.replace(poBoxRe, () => {
        count += 1;
        return '[REDACTED_ADDRESS]';
      });
      // 2: Street addresses: house number and street words stay on the SAME line; at most ONE newline is
      // permitted directly before an unambiguous full street suffix ("123 Baker\nStreet", "123 Old Baker\nStreet"),
      // never before abbreviated/ambiguous suffixes ("Dr.", "St.", "Ct.", "Close", "Place", "Way", "Square") and
      // never matching ALL-CAPS radiology "CT". When a same-line address ends in "Dr"/"Dr."/"DR." immediately
      // followed by a capitalized person name, preserve the "Dr." title for the subsequent honorific_name pass so
      // both the address and doctor/person name are redacted ("[REDACTED_ADDRESS] [REDACTED_NAME]").
      const streetRe = streetAddressPattern('g');
      const nextNameAfterDrInlineRe = new RegExp(
        `^[ \\t]+(?:\\p{Lu}\\.?[ \\t]+){0,2}(?:${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`,
        'u',
      );
      const nextNameAfterDrDotRe = new RegExp(
        `^[ \\t]*(?:\\r?\\n[ \\t]*)?(?:\\p{Lu}\\.?[ \\t]+){0,2}(?:${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`,
        'u',
      );
      out = out.replace(streetRe, (match, firstWord, fullSuf, inlineSuf, offset, fullStr) => {
        if (STREET_DOSAGE_UNITS.has(firstWord.toUpperCase())) return match;
        const suffix = fullSuf || inlineSuf || '';
        if (opts.redactNames !== false && /^dr\.?$/i.test(suffix)) {
          const afterPos = offset + match.length;
          const tail = fullStr.slice(afterPos, afterPos + 48);
          const nm = (suffix.endsWith('.') ? nextNameAfterDrDotRe : nextNameAfterDrInlineRe).exec(tail);
          if (nm) {
            const tok = nm[1];
            const nextChar = fullStr[afterPos + nm[0].length] ?? '';
            const isAllCapsTok = tok === tok.toUpperCase() && tok.length >= 2;
            const isAcronym = tok === 'SpO2' || tok === 'Spo2' || (isAllCapsTok && CLINICAL_ALLCAPS_WORDS.has(tok));
            const low = tok.toLowerCase();
            const allowedForPeriodlessDr = suffix !== 'DR' || (isAllCapsTok && !ALLCAPS_HONORIFIC_CLINICAL_WORDS.has(low));
            if (
              !isAcronym
              && !HONORIFIC_NON_NAME_WORDS.has(low)
              && !(nextChar === ':' && CLINICAL_HEADING_WORDS.has(low))
              && allowedForPeriodlessDr
            ) {
              count += 1;
              return `[REDACTED_ADDRESS] ${suffix}`;
            }
          }
        }
        count += 1;
        return '[REDACTED_ADDRESS]';
      });
      return { text: out, matches: count };
    },
  },
  {
    id: 'honorific_name',
    label: 'Person / clinician name',
    severity: 'HIGH',
    token: '[REDACTED_NAME]',
    customScrub(text) {
      let out = /[\u0300-\u036f]/.test(text) ? text.normalize('NFC') : text;
      let count = 0;

      const isClinicalAcronym = tok => tok === 'SpO2' || tok === 'Spo2' || (tok === tok.toUpperCase() && CLINICAL_ALLCAPS_WORDS.has(tok));
      const isValidNameTok = tok => {
        const low = tok.toLowerCase();
        if (NON_SURNAME_WORDS.has(low)) return false;
        if (isClinicalAcronym(tok)) return false;
        return true;
      };
      const startsClinicalHeadingOrMetric = (tok, afterPos, allowBareNumber = false) => {
        const after = out.slice(afterPos, afterPos + 32);
        const low = tok.toLowerCase();
        if (CLINICAL_VITAL_ACRONYMS.has(tok) && /^[ \t]*(?::|\d)/.test(after) && !AGE_OR_SEX_NUM_RE.test(after)) {
          return true;
        }
        if (CLINICAL_HEADING_WORDS.has(low) && /^[ \t]*(?::|\d)/.test(after)) {
          return true;
        }
        if (COLON_CLINICAL_LABEL_WORDS.has(low)) {
          if (/^[ \t]*:/.test(after) || SCORE_FRACTION_RE.test(after)) return true;
          if (allowBareNumber && /^[ \t]+\d/.test(after) && !AGE_OR_SEX_NUM_RE.test(after)) return true;
        }
        const nextWord = after.match(/^[ \t]+([A-Za-z][A-Za-z'-]{1,20})/)?.[1]?.toLowerCase() ?? '';
        return Boolean(nextWord && CLINICAL_HEADING_PHRASES.has(`${low} ${nextWord}`));
      };
      // Surname position (2nd token after honorific or label): accepts surname-compatible words like
      // "Head", "Day", "May", "Flint", "Blood", "Pain", "Scale" and ALL-CAPS surnames like "SHARMA",
      // rejecting clinical verbs, unambiguous headings, acronyms, or tokens starting a clinical heading/metric.
      // Bare digits (e.g. ages "45F", "36-year-old", "34 y/o") are NOT treated as metrics in surname position.
      const isValidSurnameAfterContext = (tok, nextChar, afterPos = -1) => {
        if (isClinicalAcronym(tok)) return false;
        const low = tok.toLowerCase();
        if (CLINICAL_VERB_OR_HEADING_STOP_WORDS.has(low)) return false;
        if (nextChar === ':' && COLON_CLINICAL_LABEL_WORDS.has(low)) return false;
        if (afterPos >= 0 && startsClinicalHeadingOrMetric(tok, afterPos, false)) return false;
        return true;
      };
      const isValidTrailingTok = (tok, firstAllCaps, nextChar, afterPos = -1) => {
        if (nextChar === ':') return false;
        if (!isValidNameTok(tok)) return false;
        if (CLINICAL_TRAILING_STOP_WORDS.has(tok.toLowerCase())) return false;
        if (afterPos >= 0 && startsClinicalHeadingOrMetric(tok, afterPos, true)) return false;
        const tokAllCaps = tok === tok.toUpperCase() && tok.length >= 2;
        if (!firstAllCaps && tokAllCaps) return false;
        return true;
      };
      const trailingNameTokRe = new RegExp(`^([ \\t]+)(?:(\\p{Lu}\\.?)[ \\t]+)?(?:${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`, 'u');

      // 1. Honorific + name: allow at most ONE newline between honorific and the first name token
      // ("Seen by Dr.\nSmith"), while keeping token-to-token gaps horizontal so headings on the next line
      // ("Dr. Jane Smith\nAssessment: stable") are never consumed.
      // Supports Title-Case honorifics, period-terminated ALL-CAPS honorifics, periodless MRS/MISS/PROF,
      // and periodless ALL-CAPS DR/MR/MS only before ALL-CAPS non-clinical surnames (preserving "MR Brain" / "MS Relapse" / "DR Screening").
      const honorificRe = new RegExp(
        `(?<![\\p{L}\\p{N}_])((?:Dr|Mr|Mrs|Ms|Miss|Prof)(?:\\.[ \\t]*(?:\\r?\\n[ \\t]*)?|[ \\t]+)|(?:DR|MR|MRS|MS|MISS|PROF)\\.[ \\t]*(?:\\r?\\n[ \\t]*)?|(?:MRS|MISS|PROF)[ \\t]+|(?:DR|MR|MS)[ \\t]+)(?:\\p{Lu}\\.?[ \\t]+){0,2}(?:${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`,
        'gu',
      );
      {
        const chunks = [];
        let cursor = 0;
        let m;
        while ((m = honorificRe.exec(out)) !== null) {
          const offset = m.index;
          const honPrefix = m[1];
          const firstTok = m[2];
          const nextAfterFirst = out[offset + m[0].length] ?? '';
          const firstAllCaps = firstTok === firstTok.toUpperCase() && firstTok.length >= 2;
          const isPeriodlessAllCaps = /^(?:DR|MR|MS|MRS|MISS|PROF)[ \t]+$/.test(honPrefix);
          // Right after an honorific, surnames like "May", "Flint", "Day", "Head", "See", "Blood", "Pain" are valid person names;
          // reject clinical acronyms, function/role words ("Mr. The", "Dr.\nPatient tolerated"), or headings followed by ':'.
          if (isClinicalAcronym(firstTok)) continue;
          if (HONORIFIC_NON_NAME_WORDS.has(firstTok.toLowerCase())) continue;
          if (nextAfterFirst === ':' && CLINICAL_HEADING_WORDS.has(firstTok.toLowerCase())) continue;
          if (isPeriodlessAllCaps) {
            const honWord = honPrefix.trim();
            if ((honWord === 'DR' || honWord === 'MR' || honWord === 'MS') && !firstAllCaps) continue;
            if (ALLCAPS_HONORIFIC_CLINICAL_WORDS.has(firstTok.toLowerCase())) continue;
          }
          let endPos = offset + m[0].length;
          for (let extra = 0; extra < 2; extra += 1) {
            const tail = out.slice(endPos, endPos + 40);
            const em = trailingNameTokRe.exec(tail);
            if (!em) break;
            const afterExtraPos = endPos + em[0].length;
            const nextChar = out[afterExtraPos] ?? '';
            const ok = extra === 0
              ? isValidSurnameAfterContext(em[3], nextChar, afterExtraPos)
              : isValidTrailingTok(em[3], firstAllCaps, nextChar, afterExtraPos);
            if (!ok) break;
            endPos = afterExtraPos;
          }
          chunks.push(out.slice(cursor, offset), '[REDACTED_NAME]');
          cursor = endPos;
          honorificRe.lastIndex = endPos;
          count += 1;
        }
        if (chunks.length) {
          chunks.push(out.slice(cursor));
          out = chunks.join('');
        }
      }

      // 2. Context-labeled person name (supports "Last,First [M.]", "Last, First [M.]", "Last , First",
      //    "First [M.] Last [Last2]", single-surname clinician labels like "Attending: Smith", and colon-less
      //    signature phrases like "Signed by Olga White").
      // Allows at most ONE newline between the label colon/dash and the first name token ("Patient Name:\nPriya Sharma\nDOB:"),
      // while keeping token-to-token gaps horizontal so headings on the next line ("Patient: Jane Doe\nDiagnosis:") stay intact.
      const labelPrefixRe = /\b(?:Patient(?:[ \t]+Name)?|Pt\.?[ \t]+Name|Pt|Name|Electronically[ \t]+signed(?:[ \t]+by)?|Co-?signed(?:[ \t]+by)?|Signed(?:[ \t]+by)?|Dictated(?:[ \t]+by)?|Verified(?:[ \t]+by)?|Authored(?:[ \t]+by)?|Reviewed[ \t]+by|Prepared[ \t]+by|Referred[ \t]+by|Ordered[ \t]+by|Completed[ \t]+by|Attending|PCP|Provider|Clinician|Doctor|Physician|Surgeon|Resident|Registrar|Consultant|Fellow|Nurse|Contact|Spouse|Daughter|Son|Mother|Father|Emergency[ \t]+Contact|Discharge[ \t]+summary)[ \t]*[*_]{0,2}[:–-][*_]{0,2}[ \t]*(?:\r?\n[ \t]*)?/gi;
      const commaNameRe = new RegExp(`^(${NAME_TOK_SRC})[ \\t]*,[ \\t]*(${NAME_TOK_SRC})(?:[ \\t]+(\\p{Lu}\\.?|${NAME_TOK_SRC}))?(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`, 'u');
      const spaceNameRe = new RegExp(`^(\\p{Lu}\\.|${NAME_TOK_SRC})(?:[ \\t]+(\\p{Lu}\\.?))?[ \\t]+(${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC}|SpO2|Spo2|SPO2)(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`, 'u');
      const singleSurnameRe = new RegExp(`^(${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)(\\]!?:\\/\\r\\n])`, 'u');
      const credentialTokRe = new RegExp(`^(?:${TRAILING_CREDENTIAL_SRC})$`);

      const matchNameAfterLabel = (prefixEnd, labelText, { colonless = false } = {}) => {
        const tail = out.slice(prefixEnd, prefixEnd + 96);
        let matchLen = 0;
        let hadRejectedTwoToken = false;
        const isStrongColonlessBy = colonless && STRONG_SIGNATURE_BY_RE.test(labelText);
        const isWeakColonlessBy = colonless && !isStrongColonlessBy;
        const cm = commaNameRe.exec(tail);
        if (cm) {
          const [, tok1, tok2, tok3] = cm;
          const end2 = cm[0].indexOf(tok2, tok1.length) + tok2.length;
          const after2Pos = prefixEnd + end2;
          const nextAfter2 = out[after2Pos] ?? '';
          const tok1Low = stripDiacritics(tok1).toLowerCase();
          const tok2Low = stripDiacritics(tok2).toLowerCase();
          const pairLow = `${tok1Low} ${tok2Low}`;
          const isHeadingColon = nextAfter2 === ':' && (CLINICAL_HEADING_WORDS.has(tok1Low) || CLINICAL_HEADING_WORDS.has(tok2Low));
          const isHonorificTok = HONORIFIC_TITLES.has(tok1Low) || (HONORIFIC_TITLES.has(tok2Low) && !tok3);
          const isRoleBlock = colonless && (CLINICAL_ROLE_OR_INSTITUTION_WORDS.has(tok1Low) || CLINICAL_ROLE_OR_INSTITUTION_WORDS.has(tok2Low));
          const hasWeakByEvidence = !isWeakColonlessBy
            || COMMON_GIVEN_NAMES.has(tok2Low)
            || hasSurnameEvidence(tok1, false, '');
          if (
            !isHonorificTok
            && !isClinicalAcronym(tok1)
            && !HONORIFIC_NON_NAME_WORDS.has(tok1Low)
            && isValidSurnameAfterContext(tok2, nextAfter2, after2Pos)
            && !CLINICAL_HEADING_PHRASES.has(pairLow)
            && !isHeadingColon
            && !isRoleBlock
            && hasWeakByEvidence
          ) {
            if (tok3) {
              const after3Pos = prefixEnd + cm[0].length;
              const nextAfter3 = out[after3Pos] ?? '';
              const firstAllCaps = tok1 === tok1.toUpperCase() && tok1.length >= 2;
              const keep3 = tok3.length <= 2
                ? (!isClinicalAcronym(tok3) && nextAfter3 !== ':')
                : isValidTrailingTok(tok3, firstAllCaps, nextAfter3, after3Pos);
              matchLen = keep3 ? cm[0].length : end2;
            } else {
              matchLen = cm[0].length;
            }
          } else if (!credentialTokRe.test(tok2)) {
            hadRejectedTwoToken = true;
          }
        } else {
          const sm = spaceNameRe.exec(tail);
          if (sm) {
            const [baseFull, tok1, mid, particle, tok2] = sm;
            const afterBasePos = prefixEnd + baseFull.length;
            const nextAfterBase = out[afterBasePos] ?? '';
            const afterBase = out.slice(afterBasePos, afterBasePos + 32);
            const tok1Low = stripDiacritics(tok1).toLowerCase();
            const tok2Low = stripDiacritics(tok2).toLowerCase();
            const pairLow = `${tok1Low} ${tok2Low}`;
            const isExplicitNameLabel = EXPLICIT_PERSON_NAME_LABEL_RE.test(labelText);
            const hasDemographicAge = AGE_OR_SEX_NUM_RE.test(afterBase);
            const salterRomanMatch = pairLow === 'salter harris'
              ? afterBase.match(/^[ \t]+(?:I|II|III|IV|V)\b/)
              : null;
            const salterAfterRoman = salterRomanMatch ? afterBase.slice(salterRomanMatch[0].length) : '';
            const isSalterRomanClinical = Boolean(
              salterRomanMatch
              && !AGE_OR_SEX_NUM_RE.test(salterAfterRoman)
              && !SALTER_CREDENTIAL_RE.test(salterAfterRoman),
            );
            const isClinicalEponymPair = !mid
              && !isExplicitNameLabel
              && !hasDemographicAge
              && CLINICAL_EPONYM_PAIRS.has(pairLow)
              && (
                CLINICAL_EPONYM_SECOND_WORDS.has(tok2Low)
                || EPONYM_LABEL_FOLLOWERS.test(afterBase)
                || (pairLow === 'rose bengal' && /^[ \t]+test\b/i.test(afterBase))
                || (pairLow === 'child pugh' && /^[ \t]*(?::|[ABC](?=\s|$|[,;.)\]!?:]))/.test(afterBase))
                || isSalterRomanClinical
                || (pairLow === 'frank blood' && FRANK_BLOOD_CLINICAL_RE.test(afterBase))
              );
            const isQualifiedNumericMetric = !mid
              && CLINICAL_QUALIFIER_WORDS.has(tok1Low)
              && COLON_CLINICAL_LABEL_WORDS.has(tok2Low)
              && /^[ \t]+\d/.test(afterBase)
              && !hasDemographicAge;
            const isHonorificTok = HONORIFIC_TITLES.has(tok1Low) || HONORIFIC_TITLES.has(tok2Low);
            // A month or modal alone is insufficient. Allow May as part of
            // a two-word signature only at a person-name boundary.
            const signedMay = isStrongColonlessBy && (tok1Low === 'may' || tok2Low === 'may')
              && SINGLE_SURNAME_FOLLOWER_RE.test(afterBase)
              && !CREDENTIAL_CLINICAL_STOP_WORDS.has(tok1Low === 'may' ? tok2Low : tok1Low);
            const isRoleBlock = colonless && (
              CLINICAL_ROLE_OR_INSTITUTION_WORDS.has(tok1Low)
              || CLINICAL_ROLE_OR_INSTITUTION_WORDS.has(tok2Low)
              || (!signedMay && NON_SURNAME_WORDS.has(tok2Low))
              || (!signedMay && NON_SURNAME_WORDS.has(tok1Low) && !COMMON_GIVEN_NAMES.has(tok1Low))
            );
            const hasByPersonEvidence = tok1.endsWith('.')
              || Boolean(mid)
              || COMMON_GIVEN_NAMES.has(tok1Low)
              || hasSurnameEvidence(tok2, Boolean(particle), afterBase);
            const isColonlessClinicalNoun = colonless
              && !hasByPersonEvidence
              && (CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(tok1Low) || CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(tok2Low));
            const hasWeakByPersonEvidence = !isWeakColonlessBy || hasByPersonEvidence;
            if (
              !isHonorificTok
              && isValidSurnameAfterContext(tok1, '')
              && !CLINICAL_HEADING_PHRASES.has(pairLow)
              && !isClinicalEponymPair
              && !isQualifiedNumericMetric
              && !isRoleBlock
              && !isColonlessClinicalNoun
              && hasWeakByPersonEvidence
            ) {
              if (isValidSurnameAfterContext(tok2, nextAfterBase, afterBasePos)) {
                matchLen = baseFull.length;
                const firstAllCaps = tok1 === tok1.toUpperCase() && tok1.length >= 2;
                for (let extra = 0; extra < 2; extra += 1) {
                  const restTail = out.slice(prefixEnd + matchLen, prefixEnd + matchLen + 40);
                  const em = trailingNameTokRe.exec(restTail);
                  if (!em) break;
                  const afterExtraPos = prefixEnd + matchLen + em[0].length;
                  const nextAfterExtra = out[afterExtraPos] ?? '';
                  const extraLow = stripDiacritics(em[3]).toLowerCase();
                  if (HONORIFIC_TITLES.has(extraLow) || !isValidTrailingTok(em[3], firstAllCaps, nextAfterExtra, afterExtraPos)) break;
                  matchLen += em[0].length;
                }
              } else if (
                !colonless
                && !tok1.endsWith('.')
                && !CLINICAL_QUALIFIER_WORDS.has(tok1Low)
                && startsClinicalHeadingOrMetric(tok2, afterBasePos, false)
              ) {
                // A labelled first name (+ optional middle initial) immediately followed by a clinical
                // heading/metric (e.g. "Patient: Priya A. Pain Score: 4", "Patient: Priya Assessment: stable",
                // "Patient: Priya Blood Pressure: 120/80"): redact the name prefix alone while preserving the heading.
                matchLen = baseFull.slice(0, baseFull.length - tok2.length).trimEnd().length;
              } else {
                hadRejectedTwoToken = true;
              }
            } else {
              hadRejectedTwoToken = true;
            }
          }
        }
        // Weaker, colon-less labels still require independent surname evidence.
        // A bare "Name:" starts a field. Embedded labels such as "Drug Name:"
        // do not provide enough evidence for an unlisted surname.
        const labelStart = prefixEnd - labelText.length;
        const bareNameInProse = /^Name\b/i.test(labelText)
          && /\S[ \t]*$/.test(out.slice(Math.max(0, labelStart - 32), labelStart));
        const allowUnlisted = colonless
          ? isStrongColonlessBy
          : !bareNameInProse && SINGLE_SURNAME_COLON_LABEL_RE.test(labelText);
        const allowSingle = allowUnlisted || (colonless && /^(?:Attending|Ordered[ \t]+by)$/i.test(labelText));
        if (matchLen === 0 && allowSingle && !hadRejectedTwoToken) {
          // Lowercase prose after "attending" is common. Only take a
          // listed surname when it fills the rest of the field.
          if (colonless && /^attending$/i.test(labelText)) {
            const lower = /^[a-z]+(?=[ \t]*(?:$|[\r\n,;.]))/.exec(tail)?.[0];
            if (lower && COMMON_SURNAMES.has(lower) && hasSurnameEvidence(lower, false)) return lower.length;
          }
          const ssm = singleSurnameRe.exec(tail);
          if (ssm) {
            const hasParticle = Boolean(ssm[1]);
            const tok = ssm[2];
            const afterSinglePos = prefixEnd + ssm[0].length;
            const listed = COMMON_SURNAMES.has(stripDiacritics(tok).toLowerCase());
            const nextAfterSingle = out[afterSinglePos] ?? '';
            const afterSingle = out.slice(afterSinglePos, afterSinglePos + 32);
            const product = !listed && /^Name\b/i.test(labelText) && isProductName(out, labelStart, afterSinglePos, tok);
            if (
              nextAfterSingle !== ':'
              && (SINGLE_SURNAME_FOLLOWER_RE.test(afterSingle)
                || (listed && /^[ \t]+(?:on|at|in|for|today|will)\b/.test(afterSingle)))
              && hasSurnameEvidence(tok, hasParticle, afterSingle, allowUnlisted)
              && !product
              && !startsClinicalHeadingOrMetric(tok, afterSinglePos, true)
            ) {
              matchLen = ssm[0].length;
              // Handle slash-paired clinician surnames (e.g. "Attending: Smith/Jones")
              if (nextAfterSingle === '/') {
                const pairTail = out.slice(afterSinglePos + 1, afterSinglePos + 48);
                const ssm2 = singleSurnameRe.exec(pairTail);
                if (ssm2) {
                  const after2Pos = afterSinglePos + 1 + ssm2[0].length;
                  const after2 = out.slice(after2Pos, after2Pos + 32);
                  if (out[after2Pos] !== ':' && SINGLE_SURNAME_FOLLOWER_RE.test(after2) && hasSurnameEvidence(ssm2[2], Boolean(ssm2[1]), after2)) {
                    matchLen += 1 + ssm2[0].length;
                  }
                }
              }
            }
          }
        }
        return matchLen;
      };

      {
        const chunks = [];
        let cursor = 0;
        let lm;
        while ((lm = labelPrefixRe.exec(out)) !== null) {
          const prefixEnd = lm.index + lm[0].length;
          const matchLen = matchNameAfterLabel(prefixEnd, lm[0], { colonless: false });
          if (matchLen > 0) {
            chunks.push(out.slice(cursor, prefixEnd), '[REDACTED_NAME]');
            cursor = prefixEnd + matchLen;
            labelPrefixRe.lastIndex = cursor;
            count += 1;
          }
        }
        if (chunks.length) {
          chunks.push(out.slice(cursor));
          out = chunks.join('');
        }
      }

      // 2b. Colon-less signature phrases ("Signed by Olga White", "Electronically signed by Priya Sharma",
      //     "Dictated by Wei Chen", "Co-signed by J. Müller", "Reviewed by Anika Park").
      //     Uses a linear pointer scan past horizontal whitespace to stay strictly O(N).
      const signatureByRe = /\b(?:Attending|(?:Electronically[ \t]+signed|Co-?signed|Signed|Dictated|Verified|Authored|Reviewed|Prepared|Referred|Ordered|Completed)[ \t]+by)(?=[ \t])/gi;
      {
        const chunks = [];
        let cursor = 0;
        let sm;
        while ((sm = signatureByRe.exec(out)) !== null) {
          let prefixEnd = sm.index + sm[0].length;
          while (prefixEnd < out.length && (out[prefixEnd] === ' ' || out[prefixEnd] === '\t')) {
            prefixEnd += 1;
          }
          const ch = out[prefixEnd];
          if (!ch || ch === ':' || ch === '–' || ch === '-') {
            if (prefixEnd > signatureByRe.lastIndex) signatureByRe.lastIndex = prefixEnd;
            continue;
          }
          const matchLen = matchNameAfterLabel(prefixEnd, sm[0], { colonless: true });
          if (matchLen > 0) {
            chunks.push(out.slice(cursor, prefixEnd), '[REDACTED_NAME]');
            cursor = prefixEnd + matchLen;
            signatureByRe.lastIndex = cursor;
            count += 1;
          } else if (prefixEnd > signatureByRe.lastIndex) {
            signatureByRe.lastIndex = prefixEnd;
          }
        }
        if (chunks.length) {
          chunks.push(out.slice(cursor));
          out = chunks.join('');
        }
      }

      // 2c. Untitled clinician names anchored by a trailing clinical credential ("Wei Nguyen, MD",
      //     "Priya Sharma, DO", "Olga White, RN", "J. Müller, PhD", "Lucía del Río, MBBS",
      //     "Anne-Marie Garcia-Lopez, FRACP"). Runs before Pass 3 so hyphenated given names like
      //     "Anne-Marie" are redacted in full rather than split on the second component ("Marie").
      //     Without a comma, require MD and a signature line, clinician cue or known name.
      if (out.includes(',') || out.includes('MD')) {
        const credAnchorRe = new RegExp(`(?:,[ \\t]{0,4}|(?<![, \\t])[ \\t]{1,4}(?=MD\\b))(${TRAILING_CREDENTIAL_SRC})(?=\\s|$|[,;.)\\]!?:\\/-])`, 'g');
        // A destination can be a clinician. Neither "moved to" nor a
        // surname like Falls or Beach establishes that MD means Maryland.
        const marylandPlace = /^(?:Baltimore|Bethesda|Silver[ \t]+Spring|Ocean[ \t]+City|Ellicott[ \t]+City)$/i;
        const isLocation = (start, end) => marylandPlace.test(out.slice(start, end))
          && /\b(?:from|in|near|to)[ \t]+$/i.test(out.slice(Math.max(0, start - 40), start));
        const singleCredNameRe = new RegExp(`(?:^|[ \\t])(${NAME_TOK_SRC})$`, 'u');
        const credNameTailRe = new RegExp(
          `(?:^|[^\\p{L}\\p{N}_'\\u2019-])(?:((?:\\p{Lu}\\.|${NAME_TOK_SRC}))[ \\t]+)?(?:((?:\\p{Lu}\\p{Ll}?\\.|${NAME_TOK_SRC}))[ \\t]+)?((?:\\p{Lu}\\.|${NAME_TOK_SRC}))[ \\t]+(?:(${SURNAME_PARTICLE_SRC})(${NAME_TOK_SRC})(?:[ \\t]+(${NAME_TOK_SRC}))?|(${NAME_TOK_SRC}))$`,
          'u',
        );
        const credChunks = [];
        let credCursor = 0;
        let cm;
        while ((cm = credAnchorRe.exec(out)) !== null) {
          const cred = cm[1];
          const isMd = cred === 'MD' || cred === 'MD.';
          const afterCred = out.slice(cm.index + cm[0].length, cm.index + cm[0].length + 28);
          const comma = cm[0].startsWith(',');
          const seenBy = !comma && /\bseen[ \t]+by[ \t]+\S+[ \t]+\S+$/i.test(out.slice(Math.max(0, cm.index - 64), cm.index));
          let needsPersonEvidence = !comma;
          if (AMBIGUOUS_BARE_CREDS.has(cred)) {
            if (AMBIGUOUS_CRED_DELIM_FOLLOWER_RE.test(afterCred)) {
              if (cred === 'PA' && /^\/(?:lat|lateral|ap|oblique)\b/i.test(afterCred)) continue;
            } else if (seenBy && /^[ \t]+today\b/i.test(afterCred)) {
              needsPersonEvidence = false;
            } else if (AMBIGUOUS_CRED_VERB_FOLLOWER_RE.test(afterCred)) {
              // "MD attending" supplies role evidence even for unlisted names.
              needsPersonEvidence = !comma || !isMd || !/^[ \t]+attending\b/i.test(afterCred);
            } else {
              continue;
            }
          }
          const winStart = Math.max(credCursor, cm.index - 64);
          let segStart = winStart;
          for (let i = cm.index - 1; i >= winStart; i -= 1) {
            const c = out[i];
            if (c === '\n' || c === '\r' || c === ';' || c === ':' || c === '(' || c === ')' || c === '[' || c === ']' || c === '!' || c === '?' || c === ',') {
              segStart = i + 1;
              break;
            }
          }
          const segment = out.slice(segStart, cm.index).replace(/[ \t]+(?:Jr|Sr)\.?$/, '');
          const nm = credNameTailRe.exec(segment);
          if (!nm) {
            const initials = /(?:^|[ \t])(\p{Lu}\.?[ \t]+\p{Lu}\.?)$/u.exec(segment);
            const single = singleCredNameRe.exec(segment);
            // A lone city and state can look like a surname and credential.
            const name = initials?.[1] || (single && hasSurnameEvidence(single[1], false) ? single[1] : null);
            if (!name || !(isMd || (comma && /^(?:R\.?N|D\.?O|Ph\.?D)\.?$/.test(cred)))) continue;
            const start = segStart + segment.length - name.length;
            if (isMd && isLocation(start, cm.index)) continue;
            credChunks.push(out.slice(credCursor, start), '[REDACTED_NAME]');
            credCursor = cm.index;
            count += 1;
            continue;
          }
          const [, rawTok0, rawTok1, tok2, particle, pTok3, pTok4, bareTok3] = nm;
          const tok0 = rawTok1 ? rawTok0 : undefined;
          const tok1 = rawTok1 || rawTok0;
          const tok3 = pTok3 || bareTok3;
          const tok4 = pTok4;
          const tok2IsInit = tok2.endsWith('.');
          const tok2Low = stripDiacritics(tok2).toLowerCase();
          const tok3Low = stripDiacritics(tok3).toLowerCase();
          if (HONORIFIC_TITLES.has(tok3Low) || isClinicalAcronym(tok3) || CREDENTIAL_CLINICAL_STOP_WORDS.has(tok3Low)) continue;
          if (tok4) {
            const tok4Low = stripDiacritics(tok4).toLowerCase();
            if (HONORIFIC_TITLES.has(tok4Low) || isClinicalAcronym(tok4) || CREDENTIAL_CLINICAL_STOP_WORDS.has(tok4Low)) continue;
          }
          if (!tok2IsInit) {
            if (HONORIFIC_TITLES.has(tok2Low) || isClinicalAcronym(tok2) || CREDENTIAL_CLINICAL_STOP_WORDS.has(tok2Low)) continue;
            const pairLow = `${tok2Low} ${tok3Low}`;
            if (CLINICAL_HEADING_PHRASES.has(pairLow) || CLINICAL_EPONYM_PAIRS.has(pairLow)) continue;
          }
          const tok0Valid = Boolean(tok0 && !tok0.endsWith('.') && !HONORIFIC_TITLES.has(stripDiacritics(tok0).toLowerCase()) && !isClinicalAcronym(tok0) && !CREDENTIAL_CLINICAL_STOP_WORDS.has(stripDiacritics(tok0).toLowerCase()));
          let keepTok1 = false;
          let keepTok0 = false;
          if (tok1) {
            const tok1IsInit = tok1.endsWith('.');
            const tok1Low = stripDiacritics(tok1).toLowerCase();
            keepTok1 = tok1IsInit
              ? (tok2IsInit || tok0Valid)
              : (!HONORIFIC_TITLES.has(tok1Low) && !isClinicalAcronym(tok1) && !CREDENTIAL_CLINICAL_STOP_WORDS.has(tok1Low));
            keepTok0 = keepTok1 && tok0Valid;
          }
          const hasCredPersonEvidence = tok2IsInit
            || (keepTok1 && tok1.endsWith('.'))
            || COMMON_GIVEN_NAMES.has(tok2Low)
            || (keepTok1 && COMMON_GIVEN_NAMES.has(stripDiacritics(tok1).toLowerCase()))
            || (keepTok0 && COMMON_GIVEN_NAMES.has(stripDiacritics(tok0).toLowerCase()))
            || hasSurnameEvidence(tok3, Boolean(particle), '');
          if (needsPersonEvidence && !hasCredPersonEvidence) {
            // Allow an unlisted pair only in a signature position. Avoid
            // interpreting a place followed by the state abbreviation as MD.
            const signature = !comma && !tok1 && !tok4 && /(?:^|\.)[ \t]*$/.test(segment.slice(0, nm.index))
              && /^(?:[ \t]*$|[ \t]*[\r\n,;.])/.test(afterCred);
            if ((!signature && !seenBy) || marylandPlace.test(`${tok2} ${tok3}`)) continue;
          }
          if (!hasCredPersonEvidence && (CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(tok2Low) || CLINICAL_OR_ABSTRACT_NOUN_SUFFIX_RE.test(tok3Low))) {
            continue;
          }
          const firstMatchedTok = tok0 || tok1 || tok2;
          let nameStartInSeg = nm.index + (nm[0].startsWith(firstMatchedTok) ? 0 : 1);
          if (tok0 && !keepTok0) {
            const pos0End = (nm[0].startsWith(tok0) ? 0 : 1) + tok0.length;
            const targetTok = keepTok1 ? tok1 : tok2;
            const nextIdx = nm[0].indexOf(targetTok, pos0End);
            if (nextIdx >= 0) nameStartInSeg = nm.index + nextIdx;
          } else if (!tok0 && tok1 && !keepTok1) {
            const pos1End = (nm[0].startsWith(tok1) ? 0 : 1) + tok1.length;
            const nextIdx = nm[0].indexOf(tok2, pos1End);
            if (nextIdx >= 0) nameStartInSeg = nm.index + nextIdx;
          }
          const absStart = segStart + nameStartInSeg;
          if (absStart < credCursor || absStart >= cm.index) continue;
          if (isMd && !hasCredPersonEvidence && isLocation(absStart, cm.index)) continue;
          credChunks.push(out.slice(credCursor, absStart), '[REDACTED_NAME]');
          credCursor = cm.index;
          count += 1;
        }
        if (credChunks.length) {
          credChunks.push(out.slice(credCursor));
          out = credChunks.join('');
        }
      }

      // 3. Common given name + optional middle initial (with or without period) + surname(s) on the SAME line.
      // Excludes recognized clinical eponym pairs in CLINICAL_EPONYM_PAIRS (never blanket-exempting common given names).
      // Advances lastIndex by first.length on non-matches so capitalized prefixes ("Patient John Smith",
      // "Patient JOHN O\u2019Connor", "Patient Mary Ann O\u2019Neill-Jones") never bypass redaction.
      const givenSurnameRe = new RegExp(
        `(?<![\\p{L}\\p{N}_])(\\p{Lu}(?:\\p{Ll}{1,18}|\\p{Lu}{1,18}))(?:[ \\t]+(\\p{Lu}\\.?))?[ \\t]+(?:${SURNAME_PARTICLE_SRC})?(${NAME_TOK_SRC})(?=[ \\t]|$|[,;.)\\]!?:\\r\\n])`,
        'gu',
      );
      const chunks = [];
      let cursor = 0;
      let m;
      while ((m = givenSurnameRe.exec(out)) !== null) {
        const [full, first, mid, last] = m;
        const offset = m.index;
        const firstLow = stripDiacritics(first).toLowerCase();
        const lastLow = stripDiacritics(last).toLowerCase();
        const isFirstAllCaps = first === first.toUpperCase() && first.length >= 2;
        const isLastAllCaps = last === last.toUpperCase() && last.length >= 2;
        const after = out.slice(offset + full.length, offset + full.length + 32);
        const pairKey = `${firstLow} ${lastLow}`;
        const isCharcotMarieTooth = !mid
          && pairKey === 'marie tooth'
          && /\bCharcot[ \t-]+$/i.test(out.slice(Math.max(0, offset - 12), offset));
        const isClinicalEponym = isCharcotMarieTooth
          || (!mid && CLINICAL_EPONYM_PAIRS.has(pairKey) && !AGE_OR_SEX_NUM_RE.test(after))
          || (NON_SURNAME_WORDS.has(lastLow) && CLINICAL_EPONYM_FOLLOWERS.test(after));
        // Allow ALL-CAPS given name with ALL-CAPS surname OR mixed/apostrophe surname ("JOHN O\u2019Connor", "JOHN SMITH")
        const caseCompatible = !isFirstAllCaps || isLastAllCaps || /^\p{Lu}(?:\p{Ll}|['\u2019]\p{Lu})/u.test(last);
        const periodlessMidConflict = Boolean(
          mid
          && !mid.endsWith('.')
          && CLINICAL_TRAILING_STOP_WORDS.has(lastLow)
          && !(AGE_OR_SEX_NUM_RE.test(after) && EPONYM_SURNAME_WORDS.has(lastLow)),
        );
        const afterFullPos = offset + full.length;
        const nextAfterFull = out[afterFullPos] ?? '';
        // Outside signatures, require a known surname and a person-like
        // boundary before interpreting the month or modal "May" as a name.
        const mayName = first === 'May' && COMMON_SURNAMES.has(lastLow)
          && SINGLE_SURNAME_FOLLOWER_RE.test(after);
        const isGivenBase = (COMMON_GIVEN_NAMES.has(firstLow) || mayName)
          && !(isFirstAllCaps && CLINICAL_ALLCAPS_WORDS.has(first))
          && caseCompatible
          && !isClinicalEponym;
        const isHeadingAfterGiven = isGivenBase
          && !periodlessMidConflict
          && (
            (nextAfterFull === ':' && COLON_CLINICAL_LABEL_WORDS.has(lastLow))
            || startsClinicalHeadingOrMetric(last, afterFullPos, false)
          );
        if (isHeadingAfterGiven) {
          // Common given name (+ optional middle initial) immediately followed by a clinical heading/metric
          // (e.g. "John A. Blood Pressure: 120/80", "John A. Pain Score: 4", "John Scale: 4", "John Pain 4/10"):
          // redact the given name prefix while preserving the clinical heading/metric verbatim.
          const prefixEndPos = offset + full.slice(0, full.length - last.length).trimEnd().length;
          chunks.push(out.slice(cursor, offset), '[REDACTED_NAME]');
          cursor = prefixEndPos;
          givenSurnameRe.lastIndex = prefixEndPos;
          count += 1;
          continue;
        }
        const hasValidPass3Last = isValidNameTok(last)
          || ((Boolean(mid) || AGE_OR_SEX_NUM_RE.test(after)) && EPONYM_SURNAME_WORDS.has(lastLow));
        const shouldRedact = isGivenBase
          && hasValidPass3Last
          && !periodlessMidConflict;
        if (shouldRedact) {
          let endPos = afterFullPos;
          // Consume up to 2 additional capitalized middle/compound surname tokens on the same line
          // (e.g. "Mary Ann McDonald", "Patient Mary Ann O\u2019Neill-Jones", "John Smith Jones")
          // without swallowing clinical verbs/headings ("John Smith Denies", "John Smith Chest X-ray").
          for (let extra = 0; extra < 2; extra += 1) {
            const tail = out.slice(endPos, endPos + 40);
            const em = trailingNameTokRe.exec(tail);
            if (!em) break;
            const afterExtraPos = endPos + em[0].length;
            const nextChar = out[afterExtraPos] ?? '';
            if (!isValidTrailingTok(em[3], isFirstAllCaps, nextChar, afterExtraPos)) break;
            endPos = afterExtraPos;
          }
          chunks.push(out.slice(cursor, offset), '[REDACTED_NAME]');
          cursor = endPos;
          givenSurnameRe.lastIndex = endPos;
          count += 1;
        } else {
          // Resume immediately after the first word so overlapping pairs starting at the second word are evaluated.
          givenSurnameRe.lastIndex = offset + first.length;
        }
      }
      if (chunks.length) {
        chunks.push(out.slice(cursor));
        out = chunks.join('');
      }
      return { text: out, matches: count };
    },
  },
  {
    id: 'existing_deid_marker',
    label: 'Pre-existing de-ID marker (___ / [**...**])',
    severity: 'INFO',
    token: null, // informational audit marker; preserved as already redacted
    fastCheck: s => s.includes('___') || s.includes('[**'),
    regex: /(?:\[\*\*[^\]]{1,120}\*\*\]|(?<!\w)_{3,}(?!\w))/g,
  },
];

const MAX_SCRUBBED_EXPORT_ROWS = 50_000;

function suppressPartition(counts, minCellCount) {
  const supIdx = new Set();
  if (minCellCount <= 0) return { supIdx, suppressTotal: false };
  counts.forEach((v, idx) => {
    if (isSuppressedCount(v, minCellCount)) supIdx.add(idx);
  });
  let supSum = 0;
  let posCount = 0;
  for (const idx of supIdx) {
    supSum += counts[idx];
    if (counts[idx] > 0) posCount += 1;
  }
  const needsMore = () => {
    if (supIdx.size === 0) return false;
    if (supIdx.size === 1) return true;
    if (posCount > 0 && supSum < minCellCount + posCount - 1) return true;
    return isSuppressedCount(supSum, minCellCount);
  };
  while (needsMore()) {
    let minVal = Infinity;
    let minIdx = -1;
    counts.forEach((v, idx) => {
      if (!supIdx.has(idx) && v > 0 && v < minVal) {
        minVal = v;
        minIdx = idx;
      }
    });
    if (minIdx < 0) break;
    supIdx.add(minIdx);
    supSum += counts[minIdx];
    posCount += 1;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  return { supIdx, suppressTotal: isSuppressedCount(total, minCellCount) || needsMore() };
}

/**
 * Scan and scrub a single clinical note string against HIPAA Safe Harbor patterns.
 * Returns first-pass scrubbed text and per-rule counts. Identifiers may remain.
 */
export function scrubClinicalNoteText(text, { redactDates = true, redactNames = true } = {}) {
  let scrubbed = String(text ?? '');
  const hitsByRule = new Map();
  let phiCount = 0;

  for (const rule of PHI_TEXT_RULES) {
    if (rule.id === 'date_full' && !redactDates) continue;
    if (rule.id === 'honorific_name' && !redactNames) continue;
    if (rule.fastCheck && !rule.fastCheck(scrubbed)) continue;

    let matches = 0;
    if (rule.customScrub) {
      const res = rule.customScrub(scrubbed, { redactDates, redactNames });
      scrubbed = res.text;
      matches = res.matches;
    } else {
      rule.regex.lastIndex = 0;
      if (rule.token) {
        scrubbed = scrubbed.replace(rule.regex, () => {
          matches += 1;
          return rule.token;
        });
      } else {
        while (rule.regex.exec(scrubbed) !== null) matches += 1;
      }
    }
    if (matches > 0) {
      hitsByRule.set(rule.id, matches);
      if (rule.severity !== 'INFO') phiCount += matches;
    }
  }
  return { scrubbed, hitsByRule, phiCount };
}

function findNoteSource(tables) {
  if (tables.note && tables.note.rows.length) {
    return { name: 'note', acc: tableAccessor(tables.note) };
  }
  for (const [name, tbl] of Object.entries(tables)) {
    const acc = tableAccessor(tbl);
    if (!acc || !acc.rows.length) continue;
    const hasText = ['note_text', 'text', 'comments', 'clinical_text', 'narrative'].some(c => acc.has(c));
    if (hasText) return { name, acc };
  }
  return null;
}

/**
 * OMOP Clinical Note De-ID & `note_nlp` Audit Engine:
 * Audits OMOP `note` (or raw clinical text CSVs) for HIPAA Safe Harbor text PHI and existing
 * de-identification markers, scrubs both note titles and note text locally into a downloadable
 * row-level CSV, and summarizes optional OMOP `note_nlp` standard-concept extraction coverage
 * without ever echoing raw `lexical_variant` strings in aggregate tables.
 */
export function runNoteDeidAudit(bundle, params = {}) {
  const { tables } = bundle;
  const redactDates = params.redactDates !== false;
  const redactNames = params.redactNames !== false;
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  const src = findNoteSource(tables);
  const nlpAcc = tableAccessor(tables.note_nlp);
  if (!src && (!nlpAcc || !nlpAcc.rows.length)) {
    throw new Error('Load an OMOP archive with a populated note or note_nlp table, or a CSV with a note_text / comments column.');
  }

  const ruleTotals = new Map();
  const ruleNotes = new Map();
  for (const rule of PHI_TEXT_RULES) {
    ruleTotals.set(rule.id, 0);
    ruleNotes.set(rule.id, 0);
  }

  let totalNotes = 0;
  let notesWithPhi = 0;
  let notesWithPreDeid = 0;
  let totalPhiMatches = 0;
  let unparsedNoteDates = 0;
  const uniquePersons = new Set();
  const scrubbedRows = [];

  if (src) {
    const { acc } = src;
    const idIdx = ['note_id', 'id', 'labevent_id'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
    const pidIdx = ['person_id', 'subject_id', 'patient_id'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
    const dtIdx = ['note_date', 'date', 'charttime'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
    const titleIdx = ['note_title', 'title', 'label', 'category'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;
    const textIdx = ['note_text', 'text', 'comments', 'clinical_text', 'narrative'].map(c => acc.index(c)).find(i => i >= 0) ?? -1;

    for (let rIdx = 0; rIdx < acc.rows.length; rIdx += 1) {
      const r = acc.rows[rIdx];
      const rawText = textIdx >= 0 && r[textIdx] !== null ? String(r[textIdx]).trim() : '';
      const rawTitle = titleIdx >= 0 && r[titleIdx] !== null ? String(r[titleIdx]).trim() : '';
      if (!rawText && !rawTitle) continue;
      totalNotes += 1;
      if (pidIdx >= 0 && r[pidIdx] !== null) uniquePersons.add(String(r[pidIdx]));

      const textRes = scrubClinicalNoteText(rawText, { redactDates, redactNames });
      const titleRes = rawTitle
        ? scrubClinicalNoteText(rawTitle, { redactDates, redactNames })
        : { scrubbed: '', hitsByRule: new Map(), phiCount: 0 };

      const combinedPhi = textRes.phiCount + titleRes.phiCount;
      const combinedHits = new Map(textRes.hitsByRule);
      for (const [rid, cnt] of titleRes.hitsByRule.entries()) {
        combinedHits.set(rid, (combinedHits.get(rid) ?? 0) + cnt);
      }

      if (combinedPhi > 0) {
        notesWithPhi += 1;
        totalPhiMatches += combinedPhi;
      }
      if ((combinedHits.get('existing_deid_marker') ?? 0) > 0) {
        notesWithPreDeid += 1;
      }
      for (const [rid, cnt] of combinedHits.entries()) {
        ruleTotals.set(rid, (ruleTotals.get(rid) ?? 0) + cnt);
        ruleNotes.set(rid, (ruleNotes.get(rid) ?? 0) + 1);
      }

      let safeDateVal = '';
      if (dtIdx >= 0 && r[dtIdx] !== null) {
        if (redactDates) {
          const parsed = extractSafeNoteYear(r[dtIdx]);
          safeDateVal = parsed.year;
          if (parsed.unparsed) unparsedNoteDates += 1;
        } else {
          safeDateVal = String(r[dtIdx]);
        }
      }

      if (scrubbedRows.length < MAX_SCRUBBED_EXPORT_ROWS) {
        scrubbedRows.push([
          idIdx >= 0 && r[idIdx] !== null ? String(r[idIdx]) : String(rIdx + 1),
          pidIdx >= 0 && r[pidIdx] !== null ? String(r[pidIdx]) : '',
          safeDateVal,
          titleRes.scrubbed,
          textRes.scrubbed,
          combinedPhi,
        ]);
      }
    }
  }

  // Optional note_nlp coverage summary — NEVER echo raw lexical_variant / snippet strings!
  let nlpRowsTotal = 0;
  let nlpNegated = 0;
  let nlpMapped = 0;
  const nlpConceptCounts = new Map();
  const concepts = buildConceptLookup(tables);
  if (nlpAcc && nlpAcc.rows.length) {
    const cidCol = nlpAcc.index('note_nlp_concept_id');
    const exCol = nlpAcc.index('term_exists');
    for (const r of nlpAcc.rows) {
      nlpRowsTotal += 1;
      const cid = cidCol >= 0 && r[cidCol] !== null ? Number(r[cidCol]) : 0;
      if (cid > 0) {
        nlpMapped += 1;
        const name = concepts.get(String(cid))?.concept_name ?? `OMOP Concept ${cid}`;
        nlpConceptCounts.set(`${cid}\t${name}`, (nlpConceptCounts.get(`${cid}\t${name}`) ?? 0) + 1);
      }
      if (exCol >= 0 && r[exCol] !== null && /^(n|no|false|0)$/i.test(String(r[exCol]).trim())) {
        nlpNegated += 1;
      }
    }
  }

  // Complementary suppression on PHI summary stats (avoid `notesWithPhi` or `totalNotes - notesWithPhi` leaks)
  const phiNotesSup = isSuppressedCount(notesWithPhi, minCellCount) || isSuppressedCount(totalNotes - notesWithPhi, minCellCount);
  const preDeidSup = isSuppressedCount(notesWithPreDeid, minCellCount) || isSuppressedCount(totalNotes - notesWithPreDeid, minCellCount);

  const headers = ['category_id', 'phi_category', 'severity', 'notes_affected', 'total_matches', 'share_of_notes_pct', 'action'];
  const rows = [];
  let anyCategorySuppressed = false;

  for (const rule of PHI_TEXT_RULES) {
    const nAff = ruleNotes.get(rule.id) ?? 0;
    const mTot = ruleTotals.get(rule.id) ?? 0;
    if (nAff === 0 && mTot === 0) continue;
    const sup = isSuppressedCount(nAff, minCellCount) || isSuppressedCount(mTot, minCellCount);
    if (sup) anyCategorySuppressed = true;
    rows.push([
      rule.id,
      rule.label,
      rule.severity,
      sup ? '[suppressed]' : String(nAff),
      sup ? '[suppressed]' : String(mTot),
      sup || totalNotes === 0 ? '—' : formatSuppressedPercent(nAff, totalNotes, minCellCount, 1),
      rule.token ? `Redacted -> ${rule.token}` : 'Pre-existing de-ID marker detected',
    ]);
  }
  if (!rows.length) {
    rows.push([
      'none',
      'No HIPAA Safe Harbor text PHI patterns detected',
      'PASS',
      '0',
      '0',
      '0.0%',
      'No configured pattern matched; review notes manually',
    ]);
  }

  // Complementary suppression across all note_nlp concepts + unmapped remainder
  const sortedNlpEntries = [...nlpConceptCounts.entries()].sort((a, b) => b[1] - a[1]);
  const topNlpEntries = sortedNlpEntries.slice(0, 25);
  const tailNlpCount = sortedNlpEntries.slice(25).reduce((s, [, c]) => s + c, 0);
  const nlpUnmapped = Math.max(0, nlpRowsTotal - nlpMapped);
  const nlpPartitionCounts = topNlpEntries.map(([, cnt]) => cnt);
  if (tailNlpCount > 0) nlpPartitionCounts.push(tailNlpCount);
  const nlpPart = suppressPartition(nlpPartitionCounts, minCellCount);
  const nlpMappedSup = nlpPart.suppressTotal
    || isSuppressedCount(nlpMapped, minCellCount)
    || isSuppressedCount(nlpUnmapped, minCellCount);
  const nlpTotalSup = isSuppressedCount(nlpRowsTotal, minCellCount) || (nlpUnmapped > 0 && nlpMappedSup);

  const nlpHeaders = ['concept_id', 'concept_name', 'mentions'];
  const nlpRows = topNlpEntries.map(([key, cnt], idx) => {
    const [cid, name] = key.split('\t');
    return [Number(cid), name, nlpPart.supIdx.has(idx) ? '[suppressed]' : String(cnt)];
  });
  if (tailNlpCount > 0) {
    const tailIdx = topNlpEntries.length;
    nlpRows.push([0, 'Other concepts', nlpPart.supIdx.has(tailIdx) ? '[suppressed]' : String(tailNlpCount)]);
  }

  const scrubbedHeaders = ['note_id', 'person_id', 'note_year_or_date', 'note_title', 'scrubbed_note_text', 'phi_matches_redacted'];
  // Raw OMOP row-level export: keep spreadsheetSafe: false so leading '-' or '+' in clinical text are not altered
  const scrubbedCsv = scrubbedRows.length
    ? toCsv(scrubbedHeaders, scrubbedRows, { spreadsheetSafe: false })
    : '';
  const scrubbedTruncated = totalNotes > MAX_SCRUBBED_EXPORT_ROWS;

  const displayPhiMatches = (anyCategorySuppressed || phiNotesSup)
    ? '[suppressed]'
    : suppressSmallCell(totalPhiMatches, minCellCount);
  const displayNotesWithPhi = phiNotesSup
    ? '[suppressed]'
    : `${notesWithPhi} (${formatSuppressedPercent(notesWithPhi, totalNotes, minCellCount, 1)})`;

  const chartItems = PHI_TEXT_RULES
    .map(r => ({ label: r.label, value: ruleNotes.get(r.id) ?? 0, tot: ruleTotals.get(r.id) ?? 0 }))
    .filter(item => item.value > 0 && !isSuppressedCount(item.value, minCellCount) && !isSuppressedCount(item.tot, minCellCount))
    .sort((a, b) => b.value - a.value)
    .map(({ label, value }) => ({ label, value }));

  return {
    headers,
    rows,
    count: rows.length,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: null, // Block handoff of privacy audit findings
    scrubbedCsv,
    stats: {
      'Notes Audited': suppressSmallCell(totalNotes, minCellCount),
      'Notes with Text PHI': totalNotes ? displayNotesWithPhi : '0',
      'Total PHI Redacted': displayPhiMatches,
      'Pre-Redacted Notes': preDeidSup ? '[suppressed]' : String(notesWithPreDeid),
      'NLP Entities (note_nlp)': nlpTotalSup ? '[suppressed]' : String(nlpRowsTotal),
      'NLP Negated': isSuppressedCount(nlpNegated, minCellCount) || isSuppressedCount(nlpRowsTotal - nlpNegated, minCellCount)
        ? '[suppressed]'
        : (nlpRowsTotal ? `${nlpNegated} (${formatSuppressedPercent(nlpNegated, nlpRowsTotal, minCellCount, 1)})` : '0'),
    },
    details: {
      sourceTable: src?.name ?? 'note_nlp',
      totalNotes: suppressSmallCell(totalNotes, minCellCount),
      uniquePersons: suppressSmallCell(uniquePersons.size, minCellCount),
      notesWithPhi: phiNotesSup ? '[suppressed]' : String(notesWithPhi),
      totalPhiMatches: displayPhiMatches,
      notesWithPreDeid: preDeidSup ? '[suppressed]' : String(notesWithPreDeid),
      nlpRowsTotal: nlpTotalSup ? '[suppressed]' : String(nlpRowsTotal),
      nlpMapped: nlpMappedSup ? '[suppressed]' : String(nlpMapped),
      nlpNegated: isSuppressedCount(nlpNegated, minCellCount) || isSuppressedCount(nlpRowsTotal - nlpNegated, minCellCount) ? '[suppressed]' : String(nlpNegated),
      unparsedNoteDates: isSuppressedCount(unparsedNoteDates, minCellCount) || isSuppressedCount(totalNotes - unparsedNoteDates, minCellCount)
        ? '[suppressed]'
        : String(unparsedNoteDates),
      scrubbedTruncated,
      minCellCount,
      table: nlpRows.length ? { headers: nlpHeaders, rows: nlpRows, count: nlpRows.length } : null,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Notes affected by HIPAA Safe Harbor text PHI / de-ID category',
          xLabel: 'Notes',
          items: chartItems,
        }
      : null,
    note: `Review every scrubbed note and title for missed identifiers before sharing. Audited ${suppressSmallCell(totalNotes, minCellCount)} clinical note(s) (${displayPhiMatches} Safe Harbor PHI matches redacted across titles and text; ${preDeidSup ? '[suppressed]' : notesWithPreDeid} notes containing pre-existing de-ID markers; ${nlpTotalSup ? '[suppressed]' : nlpRowsTotal} note_nlp records).${unparsedNoteDates > 0 ? ' Some note_date values lacked a 4-digit year and were cleared during date redaction.' : ''} Automated scrubbing can miss identifiers and cannot replace human review. No raw PHI or note_nlp lexical_variant values appear in this aggregate report; the downloadable scrubbed notes CSV is row-level and excluded from cross-app handoff${scrubbedTruncated ? ` (capped at ${MAX_SCRUBBED_EXPORT_ROWS.toLocaleString('en-US')} notes)` : ''}.`,
  };
}
