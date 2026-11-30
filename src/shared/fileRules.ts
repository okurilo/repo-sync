import { minimatch } from 'minimatch';
import type { Profile, Settings } from './types';
export const MAX_FILE_RULES = 200;
export const MAX_FILE_RULE_LENGTH = 512;
const matchOptions = { dot: true, nonegate: true };
export function validFileRule(rule: string): boolean {
  return !rule.startsWith('!') && !rule.includes('\\') && !rule.startsWith('/') && minimatch.makeRe(rule, matchOptions) !== false;
}
export function effectiveRules(settings: Settings, profile: Profile): string[] {
  return [...new Set([...settings.globalExclusions.filter(rule => !profile.filters?.disabled.includes(rule)), ...(profile.filters?.extra ?? profile.exclusions)])];
}
export function excludedRule(name: string, oldPath: string | undefined, rules: string[]): string | undefined {
  return rules.find(rule => minimatch(name, rule, matchOptions) || !!oldPath && minimatch(oldPath, rule, matchOptions));
}

export function imageOperation(entry: { path: string; oldPath?: string }): boolean {
  return [entry.path, entry.oldPath].some(name => !!name && /\.(?:png|jpe?g|jfif|gif|webp|avif|svgz?|ico|bmp|tiff?|apng|heic|heif)$/i.test(name));
}
