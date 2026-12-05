import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { inside, type Workspace } from './workspace.js';

export type Risk = 'read' | 'local_create' | 'delete' | 'overwrite' | 'external_send' | 'privilege' | 'opaque' | 'forbidden' | 'outside_workspace';
export interface CommandPolicy { level: 'safe' | 'approval' | 'blocked'; risk: Risk }

/** A deliberately small automatic set. Unparsed shell syntax never gets an automatic grant. */
function simpleWords(command: string): string[] | undefined {
  const pattern = /"[^"$`\\]*"|'[^']*'|[a-zA-Z0-9_./%+:=@,-]+/gy;
  const words: string[] = [];
  let offset = 0;
  while (offset < command.length) {
    const space = /^[ \t]+/.exec(command.slice(offset));
    if (space) offset += space[0].length;
    if (offset === command.length) break;
    pattern.lastIndex = offset;
    const match = pattern.exec(command);
    if (!match) return undefined;
    words.push(match[0].replace(/^(['"])([\s\S]*)\1$/, '$2'));
    offset = pattern.lastIndex;
    // Adjacent quoted/unquoted fragments could construct an unexpected executable.
    if (offset < command.length && !/[ \t]/.test(command[offset]!)) return undefined;
  }
  return words.length ? words : undefined;
}

function safeProgram(words: string[]): boolean {
  const [name, ...args] = words;
  if (name === 'pwd') return args.length === 0;
  if (name === 'printf' || name === 'echo') return true;
  if (name === 'ls') return args.every((arg) => !arg.startsWith('-') || /^-[alh1d]+$/.test(arg) || arg === '--');
  if (name === 'cat' || name === 'wc') return args.every((arg) => !arg.startsWith('-') || /^-[nblcw]+$/.test(arg) || arg === '--');
  if (name === 'mkdir') return args.length > 0 && args.every((arg) => !arg.startsWith('-') || arg === '-p' || arg === '--');
  if (name === 'touch') return args.length > 0 && args.every((arg) => !arg.startsWith('-') || arg === '--');
  return false;
}

async function fileArgsInside(words: string[], workspace: Workspace, cwd: string): Promise<boolean> {
  if (['pwd', 'printf', 'echo'].includes(words[0]!)) return true;
  if (!['ls', 'cat', 'wc', 'mkdir', 'touch', 'rm', 'rmdir', 'cp', 'mv', 'truncate', 'tee', 'head', 'tail'].includes(words[0]!)) return true;
  for (const arg of words.slice(1).filter((arg) => !arg.startsWith('-'))) {
    const path = resolve(cwd, arg);
    if (!inside(workspace.root, path) || (isAbsolute(arg) && !inside(workspace.root, arg))) return false;
    // Find the nearest existing ancestor, including the final target if it exists.
    let ancestor = path;
    while (true) {
      try {
        if (!inside(workspace.root, await realpath(ancestor))) return false;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === workspace.root) return false;
        ancestor = dirname(ancestor);
      }
    }
  }
  return true;
}

export async function classifyCommand(command: string, workspace: Workspace, cwd: string): Promise<CommandPolicy> {
  // Non-negotiable process/system/credential blacklist. Approval cannot override it.
  if (/\b(sudo|su|doas|mkfs\w*|mount|umount|reboot|shutdown|poweroff|systemctl|service|kill|pkill|killall|chown|chmod|crontab|ssh|scp|sftp)\b/i.test(command)
    || /:\s*\(\s*\)\s*\{|\/(?:proc|sys|dev)\/|\b(?:MUSE_LLM_API_KEY|DEEPSEEK_API_KEY)\b|(?:^|[\s/])\.env(?:\b|\.)/i.test(command)) {
    return { level: 'blocked', risk: 'forbidden' };
  }
  const words = simpleWords(command);
  if (words && !await fileArgsInside(words, workspace, cwd)) return { level: 'blocked', risk: 'outside_workspace' };

  // Plain creation of a new file is ordinary work; the runner also uses noclobber.
  const redirect = /^(.+?)\s+>\s+([a-zA-Z0-9_./-]+)\s*$/.exec(command);
  if (redirect) {
    const producer = simpleWords(redirect[1]!);
    const target = resolve(cwd, redirect[2]!);
    if (!inside(workspace.root, target)) return { level: 'blocked', risk: 'outside_workspace' };
    if (producer && ['printf', 'echo'].includes(producer[0]!)) {
      try {
        if (!inside(workspace.root, await realpath(dirname(target)))) return { level: 'blocked', risk: 'outside_workspace' };
        await lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { level: 'safe', risk: 'local_create' };
      }
    }
  }
  if (/\b(rm|rmdir|unlink|shred)\b|\bfind\b[^\n]*-delete\b/.test(command)) return { level: 'approval', risk: 'delete' };
  if (/\b(curl|wget|git|npm|pnpm|pip|http|https|nc|netcat|mail|sendmail)\b/i.test(command)) return { level: 'approval', risk: 'external_send' };
  if (/>|\b(cp|mv|dd|truncate|tee)\b|\bsed\b.*-i/.test(command)) return { level: 'approval', risk: 'overwrite' };
  if (words && safeProgram(words)) return { level: 'safe', risk: ['mkdir', 'touch'].includes(words[0]!) ? 'local_create' : 'read' };
  return { level: 'approval', risk: 'opaque' };
}

export const RISK_TEXT: Record<Risk, string> = {
  read: '查看工作目录中的信息。', local_create: '在工作目录中新建文件或文件夹。',
  delete: '会删除工作目录中的文件。', overwrite: '会覆盖、移动或改写工作目录中的文件。',
  external_send: '可能联网发送资料或改变外部状态，请核对命令中的目标和内容。',
  privilege: '可能改变权限。', opaque: '这段脚本或组合命令的影响无法自动确认，请核对完整命令。',
  forbidden: '命令命中系统、跨机或凭据保护规则，已拦截。', outside_workspace: '命令目标超出工作目录，已拦截。',
};
