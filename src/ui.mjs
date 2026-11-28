import { readFileSync } from 'node:fs';

/**
 * A UI é um único arquivo estático: HTML + CSS + JS vanilla, sem build e sem
 * dependências. É lido uma vez no boot e servido em `/` e `/ui`. Não carrega
 * segredo nenhum — o token é digitado na página e fica só no localStorage.
 */
export const uiHtml = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
