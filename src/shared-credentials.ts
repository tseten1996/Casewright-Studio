// Credentials that logs hold without a name and a colon beside them: in the user part of a URL whose password
// looks like punctuation, in the arguments of a command, and in the query of a signed URL.

// Node accepts quotes and brackets in the user part of a URL. Only a slash, "?", "#" or, outside a Location
// header, a space ends it.
const address = /((?<![a-z\d+.-])(?:(?:https?|wss?|ftp):[\\/]*|[a-z][a-z\d+.-]{0,20}:[\\/]{2,})|(?<![\\/])[\\/]{2,})([^\s\\/?#]*)/gi;
const location = /(?<![\w-])location\\*(["'`]?)[ \t]*[:=]\s*\\*(["'`]?)((?:https?|wss?|ftp):[\\/]*|[a-z][a-z\d+.-]{0,20}:[\\/]{2,}|[\\/]{2,})([^\r\n\\/?#]*)/gi;
// A whole host in quotes before another value in the same quotes, as in {"url":"//host","owner":"@team"}. Without the
// opening quote, or with other text before the closing one, the quotes can be part of a password.
const quotedHost = /^(["'`])(?:[\w.-]+|\[[a-f\d:.]+\])(?::\d{1,5})?\1[)\]}]*\s*[,:;][^]*?\1/i;
// A host with an optional port, then the punctuation or space that ends it.
const plainHost = /^(?:localhost|[a-z\d-]+(?:\.[a-z\d-]+)+|\[[a-f\d:.]+\])(?::\d{1,5})?[\s"'`<>()[\]{},;]/i;
const startsAddress = /^$|[\s"'`<>()[\]{}=,;|&:]/;
const packageVersion = /^[\^~]?\d{1,4}(?:\.\d{1,4}){0,2}(?![\w:-]|\.\w)/;

function holdsUser(before: string, scheme: string, part: string, isLocation: boolean) {
  if (quotedHost.test(before + part)) return false;
  const at = part.lastIndexOf('@');
  const [user, host] = [part.slice(0, at), part.slice(at + 1)];
  // The cassette rules read a user part without punctuation.
  if (at < 0 || !/\w/.test(user) || !/[\s"'`<>]/.test(user)) return false;
  if (!user.includes(':') && !/:/.test(scheme) && (!startsAddress.test(before) || packageVersion.test(host))) return false;
  // Text after a complete address can mention a team or a package, as in <a href="//shop.example">@team</a>.
  return (isLocation && !/\s/.test(user)) || !plainHost.test(user) || /^[\w-]+(?:\.[\w-]+)+/.test(host);
}

function holdsUrlUser(text: string) {
  // An escaped quote is part of the password. A backslash would otherwise end the user part.
  return [text, text.replace(/(?<!\\)\\+(?=["'`])/g, '')].some(form =>
    [...form.matchAll(address)].some(({ 1: scheme, 2: part, index }) => holdsUser(form.charAt(index - 1), scheme, part, false)) ||
    [...form.matchAll(location)].some(({ 1: nameEnd, 2: quote, 3: scheme, 4: part, index }) =>
      // The quotes can hold the whole header instead of its value.
      holdsUser(quote || (nameEnd ? '' : form.charAt(index - 1)), scheme, part, true)));
}

const secretFlag = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|access|private|secret|auth)[-_]?key)$|(?:^|[-_])(?:pass|auth|bearer|cookie|session(?:[-_]?id)?)$/i;
const space = String.raw`[ \t]+(?:\\\r?\n\s*)*`;
// An option, then its value on the same line, on a continued line or as the next item of an argument list.
const separator = String.raw`(?:\s*=\s*|\\*["'\x60][ \t]*[,:=]?\s*(?=\\*["'\x60])|${space})`;
// A shell reads a quoted option and its value separately, so the value can stand without quotes. It cannot start with a
// parenthesis, as in: unknown option '--token' (Did you mean --user?)
const quotedOption = String.raw`(?<!\\)(\\*["'\x60])--?([a-z][\w-]*)\2(?:=|${space})(?!\()`;
const option = new RegExp(String.raw`(?:(?<![\w-])--?([a-z][\w-]*)${separator}|${quotedOption})(?=\S)`, 'gi');
// Another option, or a shell operator, instead of a value.
const noValue = /\\*["'`]?--?(?:[a-z\d]?(?![\w-])|-)|--[a-z]|[|&;<>]+\s/iy;
const operator = /[|&;<>]+\s/y;
// Prose about the option. One ordinary word is not enough, because it can be the password, and neither is "is set to".
const states = 'required|missing|needed|optional|deprecated|invalid|unknown|unsupported|supported|allowed|set|unset|empty|given|' +
  'provided|specified|used|found|recognized|accepted|rejected|expected|expired';
const prose = new RegExp(String.raw`(?:(?:flag|option|argument|parameter|value)\s+)?(?:(?:is|was|are|were|(?:must|should|cannot|can)(?:\s+not)?\s+be)` +
  String.raw`\s+(?:not\s+)?(?:${states})|(?:requires|needs|has)\s+(?:an?|no)\s+(?:value|argument))(?![\w-]|[.:@/=]\S|\s+(?:to|as|with)\b)`, 'iy');
const instruction = /\b(?:use|pass|provide|specify|add|set|either)\s+["'`]?$/i;
const continued = /(?:to\s+(?:continue|authenticate|log|sign|connect|enable|run|retry)|(?:and|or)\s+--?[a-z][\w-]*)(?![\w-]|[.:@/=]\S)/iy;

// A quoted option can stand before a value without quotes, because a user and password always hold a colon.
const userOption = new RegExp(String.raw`(?<![\w-])(?:--(?:proxy-)?user|-[a-z]{0,8}u)(?:${separator}|["'\x60](?:=|${space})|(?=[^\s-]))`, 'gi');
const escapedItem = /(\\+["'`])[^]*?\1/y;
const quotedPart = /"(?:\\[^]|[^"\\])*"|'[^']*'|`[^`]*`/y;
const barePart = /(?:\\[^]|[^\s"'`\\])+/y;

function partAt(pattern: RegExp, text: string, index: number) {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

// Reads one argument as a shell does, so "qa":"x" and "o'brien:x" are each one value.
function argumentAt(text: string, start: number, isListItem: boolean) {
  // The items of an argument list are separate values.
  if (isListItem) return partAt(escapedItem, text, start) ?? partAt(quotedPart, text, start) ?? partAt(barePart, text, start) ?? '';
  const line = text.slice(Math.max(0, start - 500), start).split('\n').at(-1);
  let value = '';
  for (let index = start; ;) {
    const quote = text.charAt(index);
    const isQuote = /["'`]/.test(quote);
    // A quote that opened before the command ends it, as in {"cmd":"curl -u qa","url":"https://host"}.
    if (isQuote && /^[\s,;)\]}]|^$/.test(text.charAt(index + 1)) && line.split(quote).length % 2 === 0) return value;
    const part = partAt(isQuote ? quotedPart : barePart, text, index);
    // Without a closing quote, the value can go on to the next space, or to the end of the line if it starts with the quote.
    if (!part) return value + (isQuote ? text.slice(index + 1, index + 1000).split(value ? /\s/ : '\n')[0] : '');
    value += isQuote ? part.slice(1, -1) : part;
    index += part.length;
  }
}

const containerCommand = /\b(?:docker|podman|nerdctl|kubectl)\b[^\n]*\b(?:run|exec|create)\b/i;
// The rest of a command. It goes on after an escaped line break, inside a quoted argument and between the items of a list.
const restOfCommand = String.raw`(?:\\\r?\n|\\[^]|(?<=[\s=:(,[{]|-\w)(?:"(?:\\[^]|[^"\\])*"|'[^']*')|(?<=,[ \t\r]*)\n|[^\n"'\\]+|["'\\])*`;
const curlCommand = new RegExp(String.raw`\bcurl\b${restOfCommand}`, 'gi');
// A command that can log in. Other options can stand before "login".
const loginTool = new RegExp(String.raw`\b(?:docker|podman|nerdctl|buildah|skopeo|oras|crane|registry|az|oc)` +
  String.raw`(?=[\\"'\x60,\s]+(?:-|login\b))${restOfCommand}`, 'gi');
// "docker login -p", "sshpass -p" and "mysql -p" take a password. For other commands, -p is often a port or a path.
const loginPassword = /[\s,]\\*["'`]?-p\\*["'`]?[ \t]*\S/i;
const shortPassword = /\bsshpass[ \t]+\\*["'`]?-p[ \t]*\S|\b(?:mysql|mariadb)\w*[ \t][^\r\n]{0,1000}(?<=\s\\*["'`]?)-p(?!\\*["'`]\s)\S/i;

// The text after "login". There, a password option needs a value, even if the value looks like another option.
function loginArguments(text: string) {
  return [...text.matchAll(loginTool)].flatMap(({ 0: command, index }) => {
    const login = /[\\"'`,\s]login\b/i.exec(command);
    return login ? [{ start: index + login.index + login[0].length, end: index + command.length }] : [];
  });
}

function holdsUserOption(text: string) {
  const curls = [...text.matchAll(curlCommand)];
  return [...text.matchAll(userOption)].some(({ 0: match, index }) => {
    const value = argumentAt(text, index + match.length, /[,:]/.test(match));
    if (!value.includes(':')) return false;
    const command = text.slice(Math.max(0, index - 500), index);
    // For curl, "qa://x" is a user and a password that starts with slashes. Elsewhere it is a URL.
    if (curls.some(curl => curl.index < index && index < curl.index + curl[0].length) || /\bcurl\b/i.test(command)) return true;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return false;
    // "-update:all" is not "-u pdate:all".
    if (/^-[a-z]+:/i.test(match + value)) return false;
    // Without curl, this can be a user and group ID, a container user, or a file and line.
    return /:./.test(value) && !/^\d+:\d+$|\/[^:]*:\d+(?::\d+)?$/.test(value) && !containerCommand.test(command.split('\n').at(-1));
  });
}

function holdsSecretOption(text: string) {
  const logins = loginArguments(text);
  return [...text.matchAll(option)].some(({ 0: match, 1: plain, 3: quoted, index }) => {
    const name = plain ?? quoted;
    if (!secretFlag.test(name) || /^no-/i.test(name)) return false;
    const start = index + match.length;
    if (logins.some(login => login.start <= index && index < login.end)) return !partAt(operator, text, start);
    if (partAt(noValue, text, start) || partAt(prose, text, start)) return false;
    return !(instruction.test(text.slice(Math.max(0, index - 20), index)) && partAt(continued, text, start));
  });
}

const azure = ['sv', 'sp', 'se', 'sr', 'st', 'ss', 'srt', 'si', 'spr', 'skoid'];
const signers = ['awsaccesskeyid', 'googleaccessid', 'ossaccesskeyid', 'key-pair-id', 'policy', 'expires'];

// Decodes a parameter name on its own, because a decoded space in another value would split the URL.
const percentDecoded = (name: string) => name.replace(/%([\da-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));

function holdsSignedUrl(text: string) {
  // A file name in the query can hold apostrophes, and quotes after "=" or before "&", so they do not end the URL.
  return text.split(/[\s<>]+|(?<!=)["`](?!&)/).some(chunk => {
    const names = new Set([...chunk.matchAll(/(?:^|[?&;("'`])((?:[\w-]|%[\da-f]{2})+)=(?!\[REDACTED\])[^&;]/gi)]
      .map(([, name]) => percentDecoded(name).toLowerCase()));
    return (names.has('sig') && azure.some(name => names.has(name))) ||
      (names.has('signature') && signers.some(name => names.has(name))) ||
      [...names].some(name => /^x-(?:amz|goog)-(?:signature|credential|security-token)$/.test(name));
  });
}

export function holdsSharedCredential(text: string) {
  return holdsUrlUser(text) || holdsSecretOption(text) || holdsUserOption(text) || shortPassword.test(text) ||
    loginArguments(text).some(({ start, end }) => loginPassword.test(text.slice(start, end))) || holdsSignedUrl(text);
}
