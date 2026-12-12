const SIDE_EFFECT_WORDS = new Set([
  'delete', 'remove', 'write', 'update', 'create', 'set', 'put', 'patch',
  'execute', 'exec', 'run', 'apply', 'migrate', 'purge', 'clear', 'drop',
  'forget', 'archive', 'disable', 'enable', 'import', 'upload', 'send', 'post',
  'reset', 'revoke', 'invalidate', 'mutate', 'modify', 'save', 'truncate',
  'kill', 'stop', 'start', 'launch', 'open', 'close', 'move', 'copy', 'rename',
  'append', 'insert', 'upsert'
]);

const COMPOUND_SIDE_EFFECT = /^(?:delete|remove|write|update|create|patch|execute|apply|migrate|purge|clear|drop|forget|archive|disable|enable|import|upload|send|post|reset|revoke|invalidate|mutate|modify|save|truncate|append|insert|upsert)(?:all|many|batch|bulk|one|by|record|records|file|files|memory|memories|scope|scopes|item|items|entry|entries|data|password|secret|secrets|config|setting|settings|tag|tags|database|table|row|rows|document|documents)$/i;

function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(word => word.toLowerCase());
}

/** 保守判断工具名是否携带写副作用；未知/拼接词宁可要求走审批。 */
export function toolNameHasSideEffect(name: string): boolean {
  return wordsOf(name).some(word => SIDE_EFFECT_WORDS.has(word) || COMPOUND_SIDE_EFFECT.test(word));
}
