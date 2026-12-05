/**
 * dsh-stall-watchdog: a turn that only thinks must not run forever.
 *
 * A model that streams reasoning without ever calling a tool or answering
 * leaves the session spinning: the turn never reaches its stop boundary, so
 * the guards that listen for `agent/turn-stopping` never fire and the user
 * watches a spinner until the session times out.
 *
 * This plugin watches the live assistant stream. When a step has produced
 * reasoning for longer than the configured budget and still has neither a
 * tool call nor an answer, it steers the agent: the turn continues with a
 * message that says what to do instead of thinking. The budget is per step,
 * so a slow but productive turn is never touched, and the plugin only ever
 * speaks once per step.
 *
 * @module dsh-stall-watchdog
 */

import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { name } from './constants.js';

export { name };

/** How long a step may reason without acting before the plugin intervenes. */
const DEFAULT_STALL_MS = 300000;

/** The message the plugin sends when a step only thinks. */
const DEFAULT_NUDGE_TEXT = [
    'Ты уже долго размышляешь без единого действия.',
    'Прекрати рассуждение и ДЕЙСТВУЙ: вызови инструмент, который делает следующий шаг задачи.',
    'Если задача неясна — задай вопрос через ask_user_question;',
    'если нужен план — вызови exit_plan_mode.',
].join(' ');

/** The message the plugin sends when a step only collects refused calls. */
const DEFAULT_REFUSAL_NUDGE_TEXT = [
    'Твой последний вызов инструмента был отклонён: тот же вызов уже не даёт нового результата.',
    'Не повторяй его. Смени стратегию: используй другой инструмент или другой источник данных,',
    'либо дай итоговый ответ по тому, что уже проверено.',
].join(' ');

/** How many refused calls end a turn. */
const DEFAULT_MAX_REFUSALS = 2;
/** How many reads of one file a turn may issue before the plugin intervenes. */
const DEFAULT_MAX_READS_PER_FILE = 4;
/** The message the plugin sends when a turn keeps reading one file. */
const DEFAULT_REREAD_NUDGE_TEXT = [
    'Ты снова и снова читаешь один и тот же файл.',
    'Хватит: файл уже прочитан, другое окно не добавляет ничего нового.',
    'Действуй по тому, что уже есть: ответь, вызови другой инструмент или правь файл.',
].join(' ');

export const Config = z.object({
    /** How long a step may reason without acting before the plugin intervenes. */
    stallMs: z.number().default(DEFAULT_STALL_MS).volatile(),
    /** The message the plugin sends when a step only thinks. */
    nudgeText: z.string().default(DEFAULT_NUDGE_TEXT).volatile(),
    /** How many refused tool calls end a turn before the plugin intervenes. */
    maxRefusals: z.number().default(DEFAULT_MAX_REFUSALS).volatile(),
    /** The message the plugin sends when a step only collects refused calls. */
    refusalNudgeText: z.string().default(DEFAULT_REFUSAL_NUDGE_TEXT).volatile(),
    /** How many reads of one file a turn may issue before the plugin intervenes. */
    maxReadsPerFile: z.number().default(DEFAULT_MAX_READS_PER_FILE).volatile(),
    /** The message the plugin sends when a turn keeps reading one file. */
    rereadNudgeText: z.string().default(DEFAULT_REREAD_NUDGE_TEXT).volatile(),
});

/**
 * Read one configuration field, unwrapping the reference the platform wraps a
 * volatile field in.
 *
 * @param {any} field - the raw field value.
 * @param {any} fallback - the value used when the field carries none.
 * @returns {any} the current value.
 */
function readField(field, fallback) {
    if (field === undefined || field === null)
        return fallback;
    if (typeof field === 'object' && typeof field.get === 'function') {
        const value = field.get();
        return value === undefined || value === null ? fallback : value;
    }
    return field;
}

/**
 * The plugin's current configuration.
 *
 * @param {any} raw - the raw second argument of `apply`.
 * @returns {{ stallMs: number, nudgeText: string }} the configuration.
 */
export function readConfig(raw) {
    if (raw === null || typeof raw !== 'object')
        raw = {};
    const stallMs = Number(readField(raw.stallMs, DEFAULT_STALL_MS));
    const maxRefusals = Number(readField(raw.maxRefusals, DEFAULT_MAX_REFUSALS));
    const maxReadsPerFile = Number(readField(raw.maxReadsPerFile, DEFAULT_MAX_READS_PER_FILE));
    return {
        stallMs: Number.isFinite(stallMs) && stallMs > 0 ? stallMs : DEFAULT_STALL_MS,
        nudgeText: String(readField(raw.nudgeText, DEFAULT_NUDGE_TEXT)),
        maxRefusals: Number.isFinite(maxRefusals) && maxRefusals > 0 ? maxRefusals : DEFAULT_MAX_REFUSALS,
        refusalNudgeText: String(readField(raw.refusalNudgeText, DEFAULT_REFUSAL_NUDGE_TEXT)),
        maxReadsPerFile: Number.isFinite(maxReadsPerFile) && maxReadsPerFile > 0 ? maxReadsPerFile : DEFAULT_MAX_READS_PER_FILE,
        rereadNudgeText: String(readField(raw.rereadNudgeText, DEFAULT_REREAD_NUDGE_TEXT)),
    };
}

/**
 * The file a shell command reads, when it reads exactly one.
 *
 * The command must reduce to one of the known read-only viewers with one path
 * argument, optionally wrapped in flags. Anything else returns undefined: a
 * pipeline, a redirect, a write, or an unknown command is not a re-read the
 * watchdog has a right to count.
 *
 * @param {string | undefined} command - the raw shell command.
 * @returns {string | undefined} the file the command reads.
 */
function shellReadTarget(command) {
    if (command === undefined)
        return undefined;
    const text = command.trim();
    if (text.length === 0)
        return undefined;
    // Split on pipes and && only; a single command keeps its quoted segments.
    const segments = text.split(/\|\||&&|\||\n|;/).map((part) => part.trim()).filter((part) => part.length > 0);
    if (segments.length !== 1)
        return undefined;
    const segment = segments[0];
    // Unwrap a leading environment assignment or `sudo`.
    let words = segment.split(/\s+/);
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))
        words.shift();
    if (words.length === 0)
        return undefined;
    const program = words[0].replace(/^.*\//, '').toLowerCase();
    const viewers = {
        cat: 'cat',
        head: 'head',
        tail: 'tail',
        sed: 'sed',
        more: 'more',
        less: 'less',
    };
    if (!(program in viewers))
        return undefined;
    // Flags consume the rest of their word, so a path is a word that is neither
    // a flag nor a number a viewer like `head -n 60` would take as an argument.
    // `sed` is the odd one: its address argument is quoted, so `'60,120p'` looks
    // like a path until the quotes are read.
    const isViewerArgument = (word) => word.startsWith('-') || /^\d+$/.test(word)
        || /^['"]?\d+(,\d+)?[a-z]?['"]?$/.test(word);
    const paths = words.slice(1).filter((word) => !isViewerArgument(word));
    if (paths.length !== 1)
        return undefined;
    const target = paths[0].replace(/^['"]|['"]$/g, '');
    return target.startsWith('/') ? target : undefined;
}

/**
 * The file a tool call reads, so a repeated read of one file is visible.
 *
 * The loop guard compares whole calls, so a model that reads the same file with
 * a different window every time never trips it. The watchdog counts the file
 * instead: a turn that reads one document over and over is stuck, whatever
 * windows it asked for.
 *
 * @param {string} name - the tool name.
 * @param {any} args - the tool arguments.
 * @returns {string | undefined} the file the call reads.
 */
export function readTarget(name, args) {
    if (args === null || typeof args !== 'object')
        return undefined;
    const text = (key) => (typeof args[key] === 'string' ? args[key] : undefined);
    // Only the tools that fetch whole file content are counted. `grep` and
    // `glob` ask a different question every time, so repeating them against one
    // file is productive work, and counting it would stop a legitimate search.
    if (name === 'read' || name === 'read_file' || name === 'view')
        // This runtime's read tool spells it `file_path`; `path` and `file` are
        // the spellings the other carriers use, and both are accepted.
        return text('file_path') ?? text('path') ?? text('file') ?? text('filename');
    // A shell command can fetch a whole file too, and a model that re-reads
    // through `cat` instead of the read tool loops just as hard. The command is
    // only counted when it reads one file and nothing else writes, so a build
    // command that happens to mention a path is left alone.
    if (name === 'bash' || name === 'shell' || name === 'local_shell') {
        const target = shellReadTarget(text('command') ?? text('cmd'));
        if (target !== undefined)
            return target;
    }
    return undefined;
}

/**
 * One step's activity, as the watchdog sees it.
 */
class StepWatch {
    constructor(agent, turn, step) {
        this.agent = agent;
        this.turn = turn;
        this.step = step;
        /** When the step last produced anything. */
        this.lastActivity = Date.now();
        /** Whether the step called a tool or answered. */
        this.acted = false;
        /** Whether the plugin already spoke about this step. */
        this.spoken = false;
        /** How many tool calls came back refused in this step. */
        this.refusals = 0;
    }
}

/**
 * Whether a tool result carries a refusal the model must not retry.
 *
 * The loop guard answers a repeated call with an error that names the
 * repetition, and the text tells the model to stop. The model can still ignore
 * that, so the watchdog counts refusals: a step that only collects refusals
 * makes no progress, and a turn that ends this way must not spin until the
 * turn budget runs out.
 *
 * @param {any} result - the tool execution result.
 * @returns {boolean} whether the result refused the call.
 */
function isRefusal(result) {
    if (result?.isError !== true)
        return false;
    const error = result.error;
    const text = [
        error?.message,
        error?.reason,
        typeof error === 'string' ? error : undefined,
    ].filter((part) => typeof part === 'string').join(' ');
    return /LOOP_GUARD|no productive progress|ACTION REQUIRED|repeated without/i.test(text);
}

/**
 * End the current turn and start the next one with a message.
 *
 * The turn is cancelled first: the step is already running, so steering it
 * would only queue a message for a step that never ends.
 *
 * @param {any} agent - the agent whose turn ends.
 * @param {string} reason - why the turn ends.
 * @param {string} text - the message that starts the next turn.
 */
function endTurn(agent, reason, text) {
    agent.cancel({ kind: 'hook', reason });
    agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
    }));
}

/**
 * Install the plugin.
 *
 * @param {any} ctx - the plugin context.
 * @param {any} config - the plugin's configuration.
 * @returns {Promise<void>} resolves once the listener is installed.
 */
export async function apply(ctx, config) {
    const settings = readConfig(config);
    const logger = ctx.logger?.('stall-watchdog');
    const note = (message) => {
        if (logger !== undefined && typeof logger.info === 'function')
            logger.info(message);
    };

    /** The step the watchdog currently watches, per agent. */
    const watches = new WeakMap();

    /**
     * Whether the current turn already produced a tool call.
     *
     * A turn that has already called a tool is working, however long its next
     * step reasons. Only a turn that has produced nothing at all is stalled,
     * so the watchdog must not interrupt a productive turn that pauses.
     */
    const productiveTurns = new WeakMap();

    /** The turn each agent is currently in, so a new turn resets productivity. */
    const lastTurn = new WeakMap();
    /**
     * How many times the current turn read each file, counted per turn.
     *
     * The loop guard fingerprints whole calls, so a model that re-reads one
     * file with a new window every time looks like a new call to it. This
     * counter ignores the window and counts the file, which catches the loop
     * the real trajectory fell into.
     */
    const readsInTurn = new WeakMap();
    /** Whether the reread interrupt already fired in the current turn. */
    const rereadSpoken = new WeakMap();

    /**
     * The watchdog's own state for one agent.
     *
     * @param {any} agent - the agent.
     * @returns {{ current?: StepWatch }} the state.
     */
    const stateOf = (agent) => {
        let state = watches.get(agent);
        if (state === undefined) {
            state = {};
            watches.set(agent, state);
        }
        return state;
    };

    /**
     * Whether this turn already re-read one file more than the budget allows.
     *
     * The call is counted whether or not it succeeds: a read that fails is not
     * a new result, and a model that re-reads a file after every refusal is
     * spinning in place. The interrupt fires once per turn, because ending the
     * turn twice only wastes the budget the model needs to answer.
     *
     * @param {any} agent - the agent that issued the call.
     * @param {any} execution - the tool execution.
     */
    const checkReread = (agent, execution) => {
        if (agent === undefined || rereadSpoken.get(agent) === true)
            return;
        const target = readTarget(execution?.name, execution?.arguments);
        if (target === undefined)
            return;
        let counts = readsInTurn.get(agent);
        if (counts === undefined) {
            counts = new Map();
            readsInTurn.set(agent, counts);
        }
        const seen = (counts.get(target) ?? 0) + 1;
        counts.set(target, seen);
        if (seen < settings.maxReadsPerFile)
            return;
        rereadSpoken.set(agent, true);
        note(`turn read ${target} ${seen} times; ending the turn`);
        try {
            endTurn(agent, 'dsh-stall-watchdog: the turn keeps reading one file', settings.rereadNudgeText);
        }
        catch (error) {
            note(`the reread interrupt failed: ${String(error)}`);
        }
    };

    // `agent/pre-step` is a waterfall: the listener must delegate, or the
    // next listener receives no decision at all.
    ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
        const watch = new StepWatch(agent, turn, step);
        // A new turn starts unproductive; a step inside a turn inherits the
        // turn's productivity.
        if (watch.turn !== lastTurn.get(agent)) {
            productiveTurns.set(agent, false);
            readsInTurn.set(agent, new Map());
            rereadSpoken.set(agent, false);
            lastTurn.set(agent, watch.turn);
        }
        stateOf(agent).current = watch;
        return next();
    });

    // A real tool call marks the turn productive: the agent is acting, and a
    // long pause between calls is not a stall.
    ctx.on('tools/execute', (execution, next) => {
        const agent = execution?.agent;
        if (agent !== undefined)
            productiveTurns.set(agent, true);
        checkReread(agent, execution);
        return next();
    });

    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        const state = stateOf(agent);
        const watch = state.current;
        if (watch === undefined)
            return;
        const chunk = frame?.chunk;
        if (chunk === undefined)
            return;
        if (chunk.type === 'tool-call-delta' || chunk.type === 'block-end') {
            // A tool call or a finished block is action: the step is alive.
            if (chunk.type === 'tool-call-delta' || chunk.block?.type === 'tool-call')
                watch.acted = true;
            watch.lastActivity = Date.now();
            return;
        }
        if (chunk.type === 'text-delta') {
            watch.acted = true;
            watch.lastActivity = Date.now();
        }
    });

    // A refused call is not progress. The loop guard tells the model to stop
    // repeating; when the model repeats anyway, the turn has to end, or the
    // agent spends the whole turn budget on the same refusal.
    ctx.on('tools/result', (execution, result) => {
        const agent = execution?.agent;
        if (agent === undefined || !isRefusal(result))
            return;
        const watch = stateOf(agent).current;
        if (watch === undefined)
            return;
        watch.refusals += 1;
        if (watch.refusals < settings.maxRefusals)
            return;
        if (watch.spoken)
            return;
        watch.spoken = true;
        note(`step ${watch.turn}/${watch.step} collected ${watch.refusals} refused calls; ending the turn`);
        try {
            endTurn(agent, 'dsh-stall-watchdog: the step only collected refused tool calls', settings.refusalNudgeText);
        }
        catch (error) {
            note(`the refusal interrupt failed: ${String(error)}`);
        }
    });

    ctx.inject(['agents'], (agentCtx) => {
        agentCtx.effect(() => {
            const timer = setInterval(() => {
                const now = Date.now();
                // The service is read through the context that owns it, so the
                // plugin works whether the host exposes it as a property or only
                // through `get`.
                const service = agentCtx.agents ?? ctx.get('agents');
                const agents = service?.list?.() ?? [];
                for (const agent of agents) {
                    const watch = stateOf(agent).current;
                    if (watch === undefined || watch.spoken)
                        continue;
                    // A turn that already called a tool is working, however long
                    // its next step reasons. Only a turn that has produced
                    // nothing at all is stalled.
                    if (productiveTurns.get(agent) === true)
                        continue;
                    if (now - watch.lastActivity < settings.stallMs)
                        continue;
                    watch.spoken = true;
                    note(`turn ${watch.turn} produced nothing for ${Math.round((now - watch.lastActivity) / 1000)}s; interrupting it`);
                    try {
                        endTurn(watch.agent, 'dsh-stall-watchdog: the step reasoned without acting', settings.nudgeText);
                    }
                    catch (error) {
                        note(`the steer failed: ${String(error)}`);
                    }
                }
            }, 15000);
            return () => clearInterval(timer);
        }, 'stall-watchdog: timer');
    });
}
