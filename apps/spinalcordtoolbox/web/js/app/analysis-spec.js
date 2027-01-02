import specData from './analysis-spec.json' with { type: 'json' };

export const SCT_SPEC = Object.freeze(specData);
export const SCT_IMAGE = specData.image;
export const SCT_VERSION = specData.version;
export const SCT_COMMANDS = Object.freeze([...specData.commands]);

const OPTION_BY_NAME = new Map(specData.options.map(opt => [opt.name, opt]));

export function validateSctSpec(spec, partNames) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec must be an object');
    if (spec.tool !== specData.tool) throw new Error(`tool must be ${specData.tool}`);
    if (!SCT_COMMANDS.includes(spec.command)) throw new Error('unknown SCT command');
    const morphometry = spec.command === 'process_segmentation';
    const allowed = morphometry ? ['tool', 'command', 'cord', 'options'] : ['tool', 'command', 'cord', 'lesion', 'options'];
    for (const key of Object.keys(spec)) {
        if (!allowed.includes(key)) throw new Error(`unknown field '${key}'`);
    }
    const roles = morphometry ? ['cord'] : ['lesion', ...('cord' in spec ? ['cord'] : [])];
    for (const role of roles) {
        if (spec[role] !== role) throw new Error(`${role} must reference the '${role}' part`);
        if (!partNames.includes(role)) throw new Error(`part '${role}' was not received`);
    }
    if (roles.length !== partNames.length) throw new Error('unused file parts');
    const options = spec.options === undefined ? {} : spec.options;
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('options must be an object');
    for (const [key, value] of Object.entries(options)) {
        const def = OPTION_BY_NAME.get(key);
        const valid = morphometry && Boolean(def) && (
            (def.kind === 'bool' && typeof value === 'boolean') ||
            (def.kind === 'slices' && validSlices(value))
        );
        if (!valid) throw new Error(`invalid SCT option '${key}'`);
    }
    return { tool: specData.tool, command: spec.command, ...Object.fromEntries(roles.map(role => [role, role])), options: { ...options } };
}

function validSlices(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 1000 &&
        value.split(',').every(range => {
            if (!/^\d+(?::\d+)?$/.test(range)) return false;
            const values = range.split(':').map(Number);
            return values.every(n => n <= 4294967295) && (values.length === 1 || values[0] <= values[1]);
        });
}

export function sctArgv(spec, fileNames = {}, paths = { input: '/job/in', output: '/job/out' }) {
    const input = role => `${paths.input}/${fileNames[role] || `${role}.nii.gz`}`;
    const args = spec.command === 'process_segmentation'
        ? ['sct_process_segmentation', '-i', input('cord'), '-o', `${paths.output}/morphometry.csv`]
        : ['sct_analyze_lesion', '-m', input('lesion'), ...(spec.cord ? ['-s', input('cord')] : []), '-ofolder', paths.output];
    for (const def of specData.options) {
        if (def.name in spec.options) {
            const value = spec.options[def.name];
            args.push(def.flag, typeof value === 'boolean' ? (value ? '1' : '0') : value);
        }
    }
    return args;
}
