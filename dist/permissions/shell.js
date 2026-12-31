const MAX_DEPTH = 8;
/** Names that can be the reusable part of a rule: no quotes, globs or `~`. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+,.\/-]+$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
/** Keywords that are followed by another command. */
const LEADING_KEYWORDS = new Set([
    "if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "coproc", "fi", "done", "esac",
]);
/** Constructs this reader does not model. */
const UNMODELLED_KEYWORDS = new Set(["case", "function", "select"]);
/** Programs whose arguments name, or are, another command. */
const WRAPPERS = new Set([
    "sh", "bash", "dash", "zsh", "ksh", "fish", "busybox",
    "env", "command", "builtin", "exec", "eval", "source", ".", "trap",
    "sudo", "doas", "su", "runuser", "pkexec", "chroot", "unshare", "nsenter", "setpriv",
    "nohup", "setsid", "nice", "ionice", "chrt", "taskset", "timeout", "stdbuf", "script", "flock",
    "xargs", "parallel", "watch", "time", "fc", "numactl", "systemd-run", "bwrap", "firejail", "valgrind", "perf", "strace", "ltrace", "gdb", "ssh",
]);
/** Builtins that evaluate their arguments: `printf -v 'a[$(cmd)]'` runs cmd. */
const EVALUATING_BUILTINS = new Set([
    "printf", "test", "[", "[[", "let", "declare", "typeset", "local", "export", "readonly",
    "read", "readarray", "mapfile", "unset", "alias", "bind", "complete", "compgen", "enable",
    "hash", "set", "shopt", "wait", "getopts",
]);
/** Could these arguments make the builtin run something we did not list? */
function mayEvaluate(name, args) {
    if (name === "let")
        return true;
    const has = (re) => args.some((a) => re.test(a.text));
    if (name === "test" || name === "[")
        return has(/^-v$/);
    if (name === "[[")
        return has(/^-(v|eq|ne|lt|le|gt|ge)$/);
    if (name === "printf")
        return has(/^-v/) || args[0]?.dynamic === true;
    return args.some((a) => a.dynamic) || has(/[`$[]/) || has(/^-\w*[in]/);
}
export function basename(word) {
    return word.split("/").pop() || word;
}
export function analyzeShell(command) {
    const reader = new Reader(command, 0);
    reader.readList(null);
    return {
        reusableWord: reader.simple && reader.runs === 1 ? reader.candidate : null,
        commands: [...reader.commands],
        opaque: reader.opaque,
    };
}
class Reader {
    src;
    depth;
    commands = new Set();
    simple = true;
    opaque = false;
    runs = 0;
    candidate = null;
    i = 0;
    constructor(src, depth) {
        this.src = src;
        this.depth = depth;
        if (depth > MAX_DEPTH)
            this.giveUp();
    }
    giveUp() {
        this.simple = false;
        this.opaque = true;
        this.i = this.src.length;
    }
    /** Read commands until `close` (")" for a subshell) or the end of input. */
    readList(close, nesting = this.depth) {
        if (nesting > MAX_DEPTH)
            return this.giveUp();
        const { src } = this;
        let words = [];
        let word = null;
        let skipNext = false; // the next word is a redirection target
        const cur = () => (word ??= { text: "", quoted: false, dynamic: false });
        const endWord = () => {
            if (word && !skipNext)
                words.push(word);
            if (word)
                skipNext = false;
            word = null;
        };
        const endCommand = () => {
            endWord();
            skipNext = false;
            this.finishCommand(words);
            words = [];
        };
        while (this.i < src.length) {
            const ch = src[this.i];
            const next = src[this.i + 1];
            if (ch === " " || ch === "\t") {
                endWord();
                this.i++;
            }
            else if (ch === "\\") {
                if (next === undefined) {
                    this.giveUp();
                }
                else {
                    if (next === "\n") {
                        this.simple = false; // bash joins the lines before reading tokens
                    }
                    else {
                        cur().text += next;
                        cur().quoted = true;
                    }
                    this.i += 2;
                }
            }
            else if (ch === "'") {
                const end = src.indexOf("'", this.i + 1);
                if (end < 0) {
                    this.giveUp();
                }
                else {
                    cur().text += src.slice(this.i + 1, end);
                    cur().quoted = true;
                    this.i = end + 1;
                }
            }
            else if (ch === '"') {
                this.readDoubleQuoted(cur(), nesting);
            }
            else if (ch === "$" || ch === "`") {
                this.readExpansion(cur(), false, nesting);
            }
            else if (ch === "#" && word === null) {
                // A comment. Quotes inside it mean nothing to bash.
                this.simple = false;
                const eol = src.indexOf("\n", this.i);
                this.i = eol < 0 ? src.length : eol;
            }
            else if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
                this.simple = false;
                if (ch === "&" && next === ">") {
                    endWord();
                    this.i += src[this.i + 2] === ">" ? 3 : 2;
                    skipNext = true;
                }
                else {
                    endCommand();
                    this.i++;
                }
            }
            else if (ch === "<" || ch === ">") {
                this.simple = false;
                if (next === "(") {
                    cur().dynamic = true;
                    this.i += 2;
                    this.readList(")", nesting + 1);
                    continue;
                }
                // `2>file`: the digits belong to the redirection, not the command.
                const w = word;
                if (w && /^(\d+|\{\w+\})$/.test(w.text))
                    word = null;
                endWord();
                if (ch === "<" && next === "<") {
                    if (src[this.i + 2] === "<")
                        this.i += 3;
                    else
                        return this.giveUp(); // here-document: the body is data with its own rules
                }
                else {
                    this.i += next === "&" || next === "|" || next === ">" || (ch === "<" && next === ">") ? 2 : 1;
                }
                skipNext = true;
            }
            else if (ch === "(") {
                this.simple = false;
                // `((v))` evaluates v, and a value like 'a[$(cmd)]' then runs cmd.
                if (next === "(")
                    this.opaque = true;
                endCommand();
                this.i++;
                this.readList(")", nesting + 1);
            }
            else if (ch === ")") {
                this.simple = false;
                endCommand();
                this.i++;
                if (close === ")")
                    return;
                this.opaque = true;
            }
            else {
                const w = cur();
                // Unquoted glob, brace or tilde characters can turn into another word.
                if ("*?[]{}~".includes(ch))
                    w.dynamic = true;
                w.text += ch;
                this.i++;
            }
        }
        endCommand();
        if (close !== null) {
            this.simple = false;
            this.opaque = true;
        }
    }
    readDoubleQuoted(word, nesting) {
        word.quoted = true;
        this.i++;
        while (this.i < this.src.length) {
            const ch = this.src[this.i];
            if (ch === '"') {
                this.i++;
                return;
            }
            if (ch === "\\") {
                const next = this.src[this.i + 1];
                if (next === undefined)
                    break;
                if (next === "\n")
                    this.simple = false;
                else
                    word.text += '$`"\\'.includes(next) ? next : ch + next;
                this.i += 2;
            }
            else if (ch === "$" || ch === "`") {
                this.readExpansion(word, true, nesting);
            }
            else {
                word.text += ch;
                this.i++;
            }
        }
        this.giveUp(); // unterminated
    }
    /** `$…` or a backtick, at the current position. */
    readExpansion(word, inDouble, nesting) {
        const { src } = this;
        if (src[this.i] === "`") {
            this.simple = false;
            word.dynamic = true;
            let body = "";
            let j = this.i + 1;
            while (j < src.length && src[j] !== "`") {
                if (src[j] === "\\" && j + 1 < src.length) {
                    body += "$`\\".includes(src[j + 1]) || (inDouble && src[j + 1] === '"') ? src[j + 1] : src[j] + src[j + 1];
                    j += 2;
                }
                else {
                    body += src[j++];
                }
            }
            if (j >= src.length)
                return this.giveUp();
            this.i = j + 1;
            this.absorb(body);
            return;
        }
        const next = src[this.i + 1];
        if (next === "(") {
            this.simple = false;
            word.dynamic = true;
            this.i += 2;
            if (src[this.i] === "(")
                this.opaque = true; // $(( … )): arithmetic, as above
            this.readList(")", nesting + 1);
            return;
        }
        if (next === "'" && !inDouble) {
            // $'…' honours backslash escapes, so \' does not end it.
            this.simple = false;
            word.dynamic = true;
            let j = this.i + 2;
            while (j < src.length && src[j] !== "'")
                j += src[j] === "\\" ? 2 : 1;
            if (j >= src.length)
                return this.giveUp();
            this.i = j + 1;
            return;
        }
        if (next === '"' && !inDouble) {
            this.simple = false;
            word.dynamic = true;
            this.i++;
            this.readDoubleQuoted(word, nesting);
            return;
        }
        if (next === "{") {
            const plain = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(src.slice(this.i, this.i + 256));
            word.dynamic = true;
            if (plain) {
                this.i += plain[0].length;
                return;
            }
            // ${x@P}, ${x:=…} and friends can run commands and nest quotes.
            return this.giveUp();
        }
        // `$` + backslash-newline + `(` is `$(`: the join hides the expansion.
        if (next === "[" || (next === "\\" && src[this.i + 2] === "\n"))
            return this.giveUp();
        if (next !== undefined && /[A-Za-z0-9_@*#?$!-]/.test(next)) {
            word.dynamic = true;
            this.i += 2;
            while (/[A-Za-z_]/.test(next) && this.i < src.length && /[A-Za-z0-9_]/.test(src[this.i]))
                this.i++;
            return;
        }
        word.text += "$";
        this.i++;
    }
    /** Fold in what a nested command string would run. */
    absorb(script) {
        const inner = new Reader(script, this.depth + 1);
        inner.readList(null);
        for (const c of inner.commands)
            this.commands.add(c);
        if (inner.opaque)
            this.opaque = true;
    }
    finishCommand(all) {
        let words = all;
        while (words.length > 0) {
            const w = words[0];
            if (!w.quoted && UNMODELLED_KEYWORDS.has(w.text)) {
                this.simple = false;
                this.opaque = true;
                return;
            }
            if (!w.quoted && w.text === "for") {
                this.simple = false;
                return; // `for x in …` runs nothing itself; its body follows `do`
            }
            if (ASSIGNMENT.test(w.text) || (!w.quoted && LEADING_KEYWORDS.has(w.text))) {
                // An assignment can swap the program (PATH=, LD_PRELOAD=, GIT_SSH_COMMAND=).
                this.simple = false;
                if (/^\w+\[/.test(w.text))
                    this.opaque = true; // the subscript is evaluated
                words = words.slice(1);
                continue;
            }
            break;
        }
        if (words.length === 0)
            return;
        this.runs++;
        const [first, ...args] = words;
        const isBracket = first.text === "[" || first.text === "[[";
        if (first.dynamic && !isBracket) {
            this.simple = false;
            this.opaque = true;
        }
        this.addCommand(first.text);
        const name = basename(first.text);
        const wraps = WRAPPERS.has(name) || (name === "find" && args.some((a) => /^-(exec|ok)/.test(a.text) || a.dynamic));
        if (wraps) {
            this.simple = false;
            for (const a of args) {
                if (a.dynamic)
                    this.opaque = true;
                if (/[\s;|&()<>`$'"\\]/.test(a.text)) {
                    // Probably a script, as in `bash -c '…'`.
                    if (a.text.startsWith("-"))
                        this.opaque = true;
                    this.absorb(a.text);
                }
                else if (!a.text.startsWith("-")) {
                    this.addCommand(a.text);
                }
            }
        }
        if (EVALUATING_BUILTINS.has(name) && mayEvaluate(name, args))
            this.opaque = true;
        if (EVALUATING_BUILTINS.has(name) || first.quoted || !PLAIN_WORD.test(first.text))
            this.simple = false;
        this.candidate = first.text;
    }
    addCommand(text) {
        if (text.length === 0)
            return;
        this.commands.add(text);
        this.commands.add(basename(text));
    }
}
//# sourceMappingURL=shell.js.map