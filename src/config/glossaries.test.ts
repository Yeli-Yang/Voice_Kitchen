import { describe, expect, it } from 'vitest';
import {
  buildGlossarySttHint,
  buildGlossarySttPhrases,
  exportGlossaryEntriesAsCsv,
  filterRelevantGlossaryEntries,
  formatGlossaryEntriesAsText,
  normalizeGlossaryGroups,
  parseGlossaryImportText,
  resolveActiveGlossaryEntries,
} from './glossaries';

describe('glossaries import, groups, and STT sanitization', () => {
  it('parses UTF-8 BOM, quoted CSV, TSV, key=val, single terms, skips header, and counts duplicates', () => {
    const raw = [
      '\uFEFFEnglish,Chinese',
      '# comment line',
      '"Azure Storage, Blob","Azure Blob 存储"',
      'Private Endpoint\t专用终结点 (Private Endpoint)',
      'Microsoft Entra ID=Microsoft Entra ID',
      'Azure AI Foundry',
      'private endpoint=重复项应被忽略',
    ].join('\r\n');

    const res = parseGlossaryImportText(raw);
    expect(res.skippedHeader).toBe(true);
    expect(res.duplicateCount).toBe(1);
    expect(res.entries).toEqual([
      { source: 'Azure Storage, Blob', target: 'Azure Blob 存储' },
      { source: 'Private Endpoint', target: '专用终结点 (Private Endpoint)' },
      { source: 'Microsoft Entra ID', target: 'Microsoft Entra ID' },
      { source: 'Azure AI Foundry', target: 'Azure AI Foundry' },
    ]);
  });

  it('round-trips CSV export and re-import losslessly', () => {
    const entries = [
      { source: 'Azure Storage, "Hot" Tier', target: 'Azure 存储（热层）' },
      { source: 'Bicep', target: 'Bicep' },
    ];
    const csv = exportGlossaryEntriesAsCsv(entries);
    expect(csv.startsWith('\uFEFFsource,target\r\n')).toBe(true);
    const reparsed = parseGlossaryImportText(csv);
    expect(reparsed.skippedHeader).toBe(true);
    expect(reparsed.entries).toEqual(entries);
  });

  it('resolves only enabled glossary groups in priority order with deduplication', () => {
    const groups = [
      { id: 'g1', name: 'Network', enabled: true, rawText: 'Private Link=专用链接\nVNet=虚拟网络' },
      { id: 'g2', name: 'Disabled', enabled: false, rawText: 'Cosmos DB=Cosmos DB' },
      { id: 'g3', name: 'AI', enabled: true, rawText: 'private link=覆盖无效\nAzure AI Foundry=Azure AI Foundry' },
    ];

    const active = resolveActiveGlossaryEntries({ glossaryGroups: groups });
    expect(active).toEqual([
      { source: 'Private Link', target: '专用链接' },
      { source: 'VNet', target: '虚拟网络' },
      { source: 'Azure AI Foundry', target: 'Azure AI Foundry' },
    ]);
  });

  it('migrates legacy customGlossaryText into an enabled group without losing entries', () => {
    const migrated = normalizeGlossaryGroups([], 'Private Link=专用链接\nEntra ID=Entra ID');
    expect(migrated).toHaveLength(1);
    expect(migrated[0].enabled).toBe(true);
    expect(migrated[0].rawText).toContain('Private Link=专用链接');

    expect(normalizeGlossaryGroups([], '')).toEqual([]);
  });

  it('splits bracketed acronyms and filters <3-char ASCII noise for STT phrases', () => {
    const entries = [
      { source: 'Azure Kubernetes Service (AKS)', target: 'Azure Kubernetes 服务' },
      { source: 'AI', target: '人工智能' },
      { source: 'VM', target: '虚拟机' },
      { source: 'FinOps / Cost Management', target: '成本管理' },
    ];
    const phrases = buildGlossarySttPhrases(entries, 20);
    expect(phrases).toEqual([
      'Azure Kubernetes Service',
      'AKS',
      'FinOps',
      'Cost Management',
    ]);
    expect(buildGlossarySttHint(entries, 3)).toBe('Azure Kubernetes Service, AKS, FinOps');
  });

  it('filters relevant glossary entries with word-boundary protection for short acronyms', () => {
    const entries = [
      { source: 'Azure Resource Manager (ARM)', target: 'Azure 资源管理器 (ARM)' },
      { source: 'Private Endpoint', target: '专用终结点' },
    ];
    expect(filterRelevantGlossaryEntries(entries, 'Please sit in the armchair')).toEqual([]);
    expect(filterRelevantGlossaryEntries(entries, 'Deploy via ARM template')).toHaveLength(1);
    expect(formatGlossaryEntriesAsText(entries)).toBe(
      'Azure Resource Manager (ARM)=Azure 资源管理器 (ARM)\nPrivate Endpoint=专用终结点',
    );
  });
});
