// Credentials that logs hold without a name and a colon beside them: in the user part of a URL whose password
// looks like punctuation, in the arguments of a command, and in the query of a signed URL.

// Node accepts quotes and brackets in the user part of a URL. Only a slash, "?", "#" or, outside a Location
// header, a space ends it.
const address = /((?<![a-z\d+.-])(?:(?:https?|wss?|ftp):[\\/]*|[a-z][a-z\d+.-]{0,20}:[\\/]{2,})|(?<![\\/])[\\/]{2,})([^\s\\/?#]*)/gi;
const location = /(?<![\w-])location\\*["'`]?[ \t]*[:=]\s*\\*["'`]?((?:https?|wss?|ftp):[\\/]*|[a-z][a-z\d+.-]{0,20}:[\\/]{2,}|[\\/]{2,})([^\r\n\\/?#]*)/gi;
// A quote that ends one value before another value in quotes starts, as in {"url":"//host","owner":"@team"}.
const nextValue = /(["'`])[)\]}]*\s*[,:;][^]*?\1/;
// A host with an optional port, then the punctuation or space that ends it.
const plainHost = /^(?:localhost|[a-z\d-]+(?:\.[a-z\d-]+)+|\[[a-f\d:.]+\])(?::\d{1,5})?[\s"'`<>()[\]{},;]/i;
const startsAddress = /^$|[\s"'`<>()[\]{}=,;|&:]/;
const packageVersion = /^[\^~]?\d{1,4}(?:\.\d{1,4}){0,2}(?![\w:-]|\.\w)/;

function holdsUser(before: string, scheme: string, text: string, isLocation: boolean) {
  const part = text.slice(0, nextValue.exec(text)?.index);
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
  return [text, text.replace(/(?<!\\)\\+(?=["'`])/g, '')].some(form => [address, location].some(pattern =>
    [...form.matchAll(pattern)].some(({ 1: scheme, 2: part, index }) =>
      holdsUser(form.charAt(index - 1), scheme, part, pattern === location))));
}

const secretFlag = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|access|private|secret|auth)[-_]?key)$|(?:^|[-_])(?:pass|auth|bearer|cookie|session(?:[-_]?id)?)$/i;
// An option, then its value on the same line, on a continued line or as the next item of an argument list.
const separator = String.raw`(?:\s*=\s*|\\*["'\x60][ \t]*,?\s*(?=\\*["'\x60])|[ \t]+(?:\\\r?\n\s*)?)`;
const option = new RegExp(String.raw`(?<![\w-])--?([a-z][\w-]*)${separator}(?=\S)`, 'gi');
// Another option, a shell operator, or prose about the option instead of a value.
const noValue = /\\*["'`]?--?(?:[a-z\d]?(?![\w-])|-)|--[a-z]|[|&;<>]+\s|(?:is|was|are|must|should|cannot|can|flag|option|argument|parameter|to|and|or|for|requires|needs|has)(?=\s+[a-z])/iy;

const userOption = new RegExp(String.raw`(?<![\w-])(?:--(?:proxy-)?user|-[a-z]{0,8}u)(?:${separator}|(?=[^\s-]))\\*(?:(["'\x60])([^"'\x60\n]*)|([^\s"'\x60]+))`, 'gi');
const containerCommand = /\b(?:docker|podman|nerdctl|kubectl)\b[^\n]*\b(?:run|exec|create)\b/i;
// "docker login -p", "sshpass -p" and "mysql -p" take a password. For other commands, -p is often a port or a path.
const shortPassword = /\b(?:docker|podman|nerdctl|buildah|skopeo|oras|crane|registry|az|oc)[ \t]+login\b[^\r\n]{0,1000}\s-p[ \t]*[^\s-]|\bsshpass[ \t]+-p[ \t]*\S|\b(?:mysql|mariadb)\w*[ \t][^\r\n]{0,1000}(?<=\s)-p[^\s-]/i;

function holdsUserOption(text: string) {
  return [...text.matchAll(userOption)].some(({ 0: match, 2: quoted, 3: bare, index }) => {
    const value = (quoted ?? bare).replace(/\\+$/, '');
    if (!value.includes(':') || /^[a-z][a-z\d+.-]*:\/\//i.test(value)) return false;
    const command = text.slice(Math.max(0, index - 500), index);
    if (/\bcurl\b/i.test(command)) return true;
    // "-update:all" is not "-u pdate:all".
    if (/^-[a-z]+:/i.test(match)) return false;
    // Without curl, this can be a user and group ID, a container user, or a file and line.
    return /:./.test(value) && !/^\d+:\d+$|\/[^:]*:\d+(?::\d+)?$/.test(value) && !containerCommand.test(command.split('\n').at(-1));
  });
}

function holdsSecretOption(text: string) {
  return [...text.matchAll(option)].some(({ 0: match, 1: name, index }) => {
    if (!secretFlag.test(name) || /^no-/i.test(name)) return false;
    noValue.lastIndex = index + match.length;
    return !noValue.test(text);
  });
}

const azure = ['sv', 'sp', 'se', 'sr', 'st', 'ss', 'srt', 'si', 'spr', 'skoid'];
const signers = ['awsaccesskeyid', 'googleaccessid', 'ossaccesskeyid', 'key-pair-id', 'policy', 'expires'];

function holdsSignedUrl(text: string) {
  return text.split(/[\s"'`<>]+/).some(chunk => {
    const names = new Set([...chunk.matchAll(/(?:^|[?&;(])([\w-]+)=(?!\[REDACTED\])[^&;]/g)].map(([, name]) => name.toLowerCase()));
    return (names.has('sig') && azure.some(name => names.has(name))) ||
      (names.has('signature') && signers.some(name => names.has(name))) ||
      [...names].some(name => /^x-(?:amz|goog)-(?:signature|credential|security-token)$/.test(name));
  });
}

export function holdsSharedCredential(text: string) {
  return holdsUrlUser(text) || holdsSecretOption(text) || holdsUserOption(text) || shortPassword.test(text) || holdsSignedUrl(text);
}
