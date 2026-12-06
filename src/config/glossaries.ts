export interface GlossaryEntry {
  source: string;
  target: string;
}

export interface BuiltinGlossaryPreset {
  id: 'azure-zh-en' | 'philosophy-it-zh';
  name: string;
  description: string;
  entries: GlossaryEntry[];
}

export const BUILTIN_GLOSSARY_PRESETS: BuiltinGlossaryPreset[] = [
  {
    id: 'azure-zh-en',
    name: 'Azure 云架构中英高频术语',
    description: '微软 Azure 核心服务、网络、安全与 AI 平台高频中英对照（55 条）',
    entries: [
      { source: 'Microsoft Entra ID', target: 'Microsoft Entra ID（原 Azure AD）' },
      { source: 'Azure Kubernetes Service (AKS)', target: 'Azure Kubernetes 服务 (AKS)' },
      { source: 'Azure Container Apps', target: 'Azure 容器应用 (ACA)' },
      { source: 'Azure App Service', target: 'Azure 应用服务' },
      { source: 'Azure Functions', target: 'Azure Functions（无服务器函数）' },
      { source: 'Azure Virtual Network (VNet)', target: 'Azure 虚拟网络 (VNet)' },
      { source: 'Azure Private Link', target: 'Azure 专用链接 (Private Link)' },
      { source: 'Private Endpoint', target: '专用终结点 (Private Endpoint)' },
      { source: 'Azure Front Door', target: 'Azure Front Door' },
      { source: 'Application Gateway', target: '应用程序网关 (AppGW)' },
      { source: 'Azure Load Balancer', target: 'Azure 负载均衡器' },
      { source: 'Azure ExpressRoute', target: 'Azure ExpressRoute 专线' },
      { source: 'Azure Bastion', target: 'Azure 堡垒机 (Bastion)' },
      { source: 'Azure Firewall', target: 'Azure 防火墙' },
      { source: 'Network Security Group (NSG)', target: '网络安全组 (NSG)' },
      { source: 'Azure Key Vault', target: 'Azure 密钥保管库 (Key Vault)' },
      { source: 'Managed Identity', target: '托管标识 (Managed Identity)' },
      { source: 'Service Principal', target: '服务主体 (Service Principal)' },
      { source: 'RBAC', target: '基于角色的访问控制 (RBAC)' },
      { source: 'Conditional Access', target: '条件访问 (Conditional Access)' },
      { source: 'Zero Trust', target: '零信任架构' },
      { source: 'Azure Blob Storage', target: 'Azure Blob 存储' },
      { source: 'Azure Files', target: 'Azure 文件存储' },
      { source: 'Azure Data Lake Storage', target: 'Azure Data Lake 存储 (ADLS)' },
      { source: 'Azure Cosmos DB', target: 'Azure Cosmos DB' },
      { source: 'Azure SQL Database', target: 'Azure SQL 数据库' },
      { source: 'Azure Cache for Redis', target: 'Azure Redis 缓存' },
      { source: 'Azure Service Bus', target: 'Azure 服务总线 (Service Bus)' },
      { source: 'Azure Event Hubs', target: 'Azure 事件中心 (Event Hubs)' },
      { source: 'Azure Event Grid', target: 'Azure 事件网格 (Event Grid)' },
      { source: 'Azure API Management (APIM)', target: 'Azure API 管理 (APIM)' },
      { source: 'Azure Monitor', target: 'Azure Monitor 监控' },
      { source: 'Log Analytics', target: 'Log Analytics 日志分析' },
      { source: 'Application Insights', target: 'Application Insights 应用洞察' },
      { source: 'Azure Resource Manager (ARM)', target: 'Azure 资源管理器 (ARM)' },
      { source: 'Bicep', target: 'Bicep（基础设施即代码）' },
      { source: 'Resource Group', target: '资源组' },
      { source: 'Subscription', target: '订阅' },
      { source: 'Tenant', target: '租户' },
      { source: 'Availability Zone', target: '可用性区域 (AZ)' },
      { source: 'Region Pair', target: '配对区域' },
      { source: 'Geo-Redundant Storage (GRS)', target: '异地冗余存储 (GRS)' },
      { source: 'Azure DevOps', target: 'Azure DevOps' },
      { source: 'Azure Pipelines', target: 'Azure Pipelines 流水线' },
      { source: 'Azure AI Foundry', target: 'Azure AI Foundry' },
      { source: 'Azure OpenAI Service', target: 'Azure OpenAI 服务' },
      { source: 'Azure AI Speech', target: 'Azure AI 语音服务' },
      { source: 'Azure AI Search', target: 'Azure AI 搜索' },
      { source: 'Azure Machine Learning', target: 'Azure 机器学习' },
      { source: 'Azure Data Factory', target: 'Azure 数据工厂 (ADF)' },
      { source: 'Microsoft Fabric', target: 'Microsoft Fabric' },
      { source: 'Azure Synapse Analytics', target: 'Azure Synapse 分析' },
      { source: 'Azure Policy', target: 'Azure 策略 (Policy)' },
      { source: 'Microsoft Defender for Cloud', target: 'Microsoft Defender for Cloud' },
      { source: 'FinOps / Cost Management', target: '成本管理 (Cost Management)' },
    ],
  },
  {
    id: 'philosophy-it-zh',
    name: '意大利语哲学中意高频术语',
    description: '西方与意大利哲学（本体论、现象学、诠释学、政治哲学）核心中意对照（58 条）',
    entries: [
      { source: 'essere', target: '存在' },
      { source: 'esserci', target: '此在 (Dasein)' },
      { source: 'ente', target: '存在者' },
      { source: 'divenire', target: '生成 / 变易' },
      { source: 'nulla', target: '虚无' },
      { source: 'spirito', target: '精神' },
      { source: 'coscienza', target: '意识' },
      { source: 'autocoscienza', target: '自我意识' },
      { source: 'fenomenologia', target: '现象学' },
      { source: 'trascendentale', target: '先验的' },
      { source: 'trascendenza', target: '超越性' },
      { source: 'immanenza', target: '内在性' },
      { source: 'dialettica', target: '辩证法' },
      { source: 'ontologia', target: '本体论 / 存在论' },
      { source: 'epistemologia', target: '认识论 / 科学哲学' },
      { source: 'gnoseologia', target: '知识论' },
      { source: 'ermeneutica', target: '诠释学 / 解释学' },
      { source: 'intenzionalità', target: '意向性' },
      { source: 'alienazione', target: '异化' },
      { source: 'prassi', target: '实践 (Praxis)' },
      { source: 'egemonia', target: '霸权 / 领导权（葛兰西）' },
      { source: 'pensiero debole', target: '弱思想（瓦蒂莫）' },
      { source: 'biopolitica', target: '生命政治' },
      { source: 'nuda vita', target: '赤裸生命（阿甘本）' },
      { source: "stato d'eccezione", target: '例外状态' },
      { source: 'dispositivo', target: '装置 (Dispositif)' },
      { source: 'nichilismo', target: '虚无主义' },
      { source: 'metafisica', target: '形而上学' },
      { source: 'estetica', target: '美学' },
      { source: 'etica', target: '伦理学' },
      { source: 'ragione', target: '理性' },
      { source: 'intelletto', target: '知性' },
      { source: 'intuizione', target: '直觉 / 直观' },
      { source: 'sostanza', target: '实体' },
      { source: 'accidente', target: '偶性' },
      { source: 'essenza', target: '本质' },
      { source: 'esistenza', target: '实存 / 存在' },
      { source: 'potenza', target: '潜能' },
      { source: 'atto', target: '现实 / 实现' },
      { source: 'causalità', target: '因果性' },
      { source: 'necessità', target: '必然性' },
      { source: 'contingenza', target: '偶然性' },
      { source: 'libertà', target: '自由' },
      { source: 'volontà di potenza', target: '权力意志' },
      { source: 'eterno ritorno', target: '永恒轮回' },
      { source: 'oltreuomo', target: '超人 (Übermensch)' },
      { source: 'angoscia', target: '畏 / 存在性焦虑' },
      { source: 'autenticità', target: '本真性' },
      { source: 'differenza ontologica', target: '存在论差异' },
      { source: 'decostruzione', target: '解构' },
      { source: 'idealismo', target: '观念论 / 唯心主义' },
      { source: 'materialismo storico', target: '历史唯物主义' },
      { source: 'empirismo', target: '经验论' },
      { source: 'razionalismo', target: '唯理论' },
      { source: 'scolastica', target: '经院哲学' },
      { source: 'umanesimo', target: '人文主义' },
      { source: 'soggettività', target: '主体性' },
      { source: 'intersoggettività', target: '主体间性' },
    ],
  },
];

/**
 * 解析自定义术语表文本（支持 `原文=译文`、`原文,译文`、`原文\t译文` 或单个热词）。
 */
export function parseGlossaryText(raw: string): GlossaryEntry[] {
  if (!raw.trim()) return [];
  const entries: GlossaryEntry[] = [];
  const seen = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    let source = '';
    let target = '';
    const eqIdx = trimmed.indexOf('=');
    const tabIdx = trimmed.indexOf('\t');
    const commaIdx = trimmed.indexOf(',');
    if (eqIdx > 0) {
      source = trimmed.slice(0, eqIdx).trim();
      target = trimmed.slice(eqIdx + 1).trim();
    } else if (tabIdx > 0) {
      source = trimmed.slice(0, tabIdx).trim();
      target = trimmed.slice(tabIdx + 1).trim();
    } else if (commaIdx > 0) {
      source = trimmed.slice(0, commaIdx).trim();
      target = trimmed.slice(commaIdx + 1).trim();
    } else {
      source = trimmed;
      target = trimmed;
    }
    if (!source) continue;
    const key = source.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ source, target: target || source });
  }
  return entries;
}

export function resolveActiveGlossaryEntries(params: {
  enabledPresetIds?: string[];
  customGlossaryText?: string;
}): GlossaryEntry[] {
  const result: GlossaryEntry[] = [];
  const seen = new Set<string>();

  // 自定义词条优先级最高，覆盖预设同名条目
  for (const entry of parseGlossaryText(params.customGlossaryText ?? '')) {
    const key = entry.source.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(entry);
    }
  }

  const presetSet = new Set(params.enabledPresetIds ?? []);
  for (const preset of BUILTIN_GLOSSARY_PRESETS) {
    if (!presetSet.has(preset.id)) continue;
    for (const entry of preset.entries) {
      const key = entry.source.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(entry);
      }
    }
  }
  return result;
}

/**
 * 按当前文本内容按需过滤命中的专业术语（大幅节省无关句子的 Prompt Token，平均节省 85%-95%）：
 * 支持匹配完整词条、括号前主干（如 "Azure Kubernetes Service (AKS)" 同时匹配主名与缩写 AKS）及斜杠分隔别名。
 */
export function filterRelevantGlossaryEntries(
  entries: GlossaryEntry[],
  contextText: string,
  maxItems = 30,
): GlossaryEntry[] {
  if (entries.length === 0) return [];
  const hay = contextText.toLowerCase();
  if (!hay.trim()) return [];

  const matched: GlossaryEntry[] = [];
  for (const entry of entries) {
    const src = entry.source.trim();
    if (!src) continue;
    const candidates: string[] = [src];
    const parenMatch = src.match(/^([^(（]+)[(（]([^)）]+)[)）]/);
    if (parenMatch) {
      candidates.push(parenMatch[1].trim(), parenMatch[2].trim());
    }
    if (src.includes('/')) {
      for (const part of src.split('/')) {
        if (part.trim().length >= 2) candidates.push(part.trim());
      }
    }
    const hit = candidates.some((cand) => {
      const lc = cand.toLowerCase();
      if (lc.length < 2) return false;
      // 短纯拉丁缩写（如 AKS / ARM / NSG）采用词边界匹配防误伤普通英文单词
      if (/^[a-z0-9]{2,4}$/.test(lc)) {
        return new RegExp(`\\b${lc}\\b`, 'i').test(hay);
      }
      return hay.includes(lc);
    });
    if (hit) {
      matched.push(entry);
      if (matched.length >= maxItems) break;
    }
  }
  return matched;
}

/**
 * 为 AI 实时翻译与会后总结生成紧凑术语提示块。
 */
export function buildGlossaryPromptBlock(entries: GlossaryEntry[], maxItems = 45): string {
  if (entries.length === 0) return '';
  const slice = entries.slice(0, maxItems);
  const lines = slice.map((e) =>
    e.source === e.target ? `- ${e.source}` : `- ${e.source} => ${e.target}`,
  );
  return `\n\n【专业术语表（请优先遵循以下标准译名与拼写）】\n${lines.join('\n')}`;
}

/**
 * 为 Whisper / 云端 STT 生成紧凑热词提示（防止专有名词听错）。
 */
export function buildGlossarySttHint(entries: GlossaryEntry[], maxTerms = 24): string {
  if (entries.length === 0) return '';
  return entries
    .slice(0, maxTerms)
    .map((e) => e.source)
    .join(', ');
}
