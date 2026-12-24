import type { AgentKind, AgentRunState, HostViewState, ViewTab } from '../protocol'

export type SupportedLocale = 'zh-TW' | 'zh-CN' | 'en' | 'ja' | 'ko' | 'cs'

export interface UiMessages {
  appTitle: string
  tabs: Record<ViewTab, string>
  navShort: Record<ViewTab, string> & { stats: string }
  breakdownModes: { agent: string; model: string; project: string; bot: string }
  tabSubtitles: Record<ViewTab, string>
  scopeAll: string
  scopeWorktree: string
  sourceFilterAll: string
  sourceFilterOrca: string
  sourceFilterExternal: string
  sourceFilterAriaLabel: string
  provenanceOrca: string
  provenanceExternalShort: string
  provenanceExternal: string
  provenanceExternalCli: string
  provenanceCli: string
  provenanceCliTooltip: string
  refreshTooltip: string
  syncPricingTooltip: string
  liveTpsLabel: string
  peakLabel: string
  avgLabel: string
  activeTokensLabel: string
  liveCostLabel: string
  todayCostLabel: string
  periodCostLabel: string
  totalTokensLabel: string
  vsPrevious: string
  inputShort: string
  cacheShort: string
  outputShort: string
  costShort: string
  costUnavailableTooltip: string
  costPartialTooltip: string
  runningAgentsHeader: string
  liveRaceLabel: string
  raceThinking: (count: number) => string
  raceWaiting: (count: number) => string
  raceSubagentsShort: (count: number) => string
  raceFilterAll: string
  raceFilterManual: string
  raceManualWorkspace: string
  raceFilterAriaLabel: string
  raceRulerStart: string
  raceRulerFinish: string
  raceDoneBadge: string
  raceThinkBadge: string
  raceWaitBadge: string
  raceBlockedBadge: string
  sessionsGroupToday: string
  sessionsGroupEarlier: string
  statsTokenMixLabel: string
  statsSourceMixLabel: string
  subagentsHeader: string
  backgroundTasksHeader: string
  reasoningLabel: string
  reasoningNotRecorded: string
  clickToInspectHint: string
  focusTerminalTooltip: string
  outputStreamLabel: string
  inputStreamLabel: string
  live1sBadge: string
  noLiveAgents: string
  noSessionsInWorktree: string
  noSessionsAll: string
  noPeriodData: string
  sessionsCountSuffix: string
  sessionsScopeAriaLabel: string
  sessionsSortAriaLabel: string
  sessionsSortNewest: string
  sessionsSortCost: string
  sortedNewestHint: string
  sortedCostHint: string
  worktreePrefix: string
  allWorkspacesLabel: string
  allWorkspacesFallback: string
  chartHourHeader: string
  chartWeekHeader: string
  chartMonthHeader: string
  /** Monday first. */
  chartDayTotal: string
  chartActiveDays: string
  chartDailyAverage: string
  chartPeakDay: string
  heatmapWeekdays: readonly string[]
  heatmapLess: string
  heatmapMore: string
  chartAllHeader: string
  byAgentHeader: string
  byModelHeader: string
  byProjectHeader: string
  byBotHeader: string
  pricingOnline: string
  pricingCached: string
  pricingBuiltin: string
  pricingModelsLoaded: (count: number) => string
  pricingModelsTooltip: string
  justNow: string
  minutesAgo: (m: number) => string
  hoursAgo: (h: number) => string
  daysAgo: (d: number) => string
  activeBadge: string
  quota5hLabel: string
  quotaWeeklyLabel: string
  quotaUsedLabel: string
  quotaResetsIn: (countdown: string) => string
  quotaResetSoon: string
  quotaNotApplicable: string
  quotaWeeklyOnlyHint: string
  quotaResetCredits: (count: number) => string
  quotaNextExpiry: (when: string) => string
  allTimeArchiveNote: (date: string) => string
  allTimeLoading: string
  hostSwitchAriaLabel: string
  hostLocal: string
  hostConnecting: (name: string) => string
  hostUnreachable: (name: string) => string
  hostNotInstalled: (name: string) => string
  hostNoData: (name: string) => string
  hostAllTimeMissing: (name: string) => string
  hostStaleSince: (time: string) => string
  quotaLocalUsage5h: string
  quotaLocalUsage7d: string
  quotaTurnsShort: (count: number) => string
  quotaRateLimitsShort: (count: number) => string
  quotaUnavailableLabel: string
  quotaLocalOnlyLabel: string
  quotaLocalOnlyHint: string
  quotaActivity5hLabel: string
  quotaDaily7dLabel: string
  quotaModelMix7dLabel: string
  quotaCacheHitRate: (pct: number) => string
  quotaBarInterval: string
  quotaTodayLabel: string
  quotaDailyAvg: (tokens: string) => string
  quotaModelOtherLabel: string
  quotaErrorLabel: string
  quotaLoadingLabel: string
  quotaSourceOff: string
  quotaNoDataLabel: string
  quotaSourceLive: string
  quotaSourceCache: string
  quotaSourceLoading: string
  quotaSourceError: string
  quotaRefreshAction: string
  quotaOtherAccounts: string
  quotaActiveAccountBadge: string
  quotaStatusOk: string
  states: Record<AgentRunState, string>
  agentNames: Record<AgentKind, string>
}

const MESSAGES: Record<SupportedLocale, UiMessages> = {
  'zh-TW': {
    appTitle: 'Token 用量計',
    tabs: {
      live: '即時監控',
      sessions: '當前 Worktree 對話',
      day: '今日統計',
      week: '本週統計',
      month: '本月統計',
      all: '全部統計',
      quotas: '額度監控'
    },
    navShort: {
      live: '即時',
      sessions: '對話',
      day: '今日',
      week: '本週',
      month: '本月',
      all: '全部',
      quotas: '額度',
      stats: '統計'
    },
    breakdownModes: {
      agent: 'Agent',
      model: '模型',
      project: '專案',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: '即時 Agent 狀態、模型與 I/O 脈衝速率',
      sessions: '依左側聚焦專案與 Worktree 由新到舊排列',
      day: '今日 24 小時累計 Token 與費用',
      week: '近 7 天累計趨勢與 Agent 佔比',
      month: '近 30 天累計趨勢與 Agent 佔比',
      all: '全部歷史累計趨勢與 Agent 佔比',
      quotas: 'Codex、Antigravity 與 Claude 的 5 小時與每週額度'
    },
    scopeAll: '全機',
    scopeWorktree: '當前 Worktree',
    sourceFilterAll: '全部',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: '外部與 CLI',
    sourceFilterAriaLabel: '依使用來源篩選',
    provenanceOrca: 'Orca',
    provenanceExternalShort: '外部',
    provenanceExternal: '外部',
    provenanceExternalCli: '外部 CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: '在已註冊工作區目錄內執行的 CLI 工作階段（歷史紀錄無法判定是否來自 Orca 終端）',
    refreshTooltip: '重新掃描對話紀錄與即時費率',
    syncPricingTooltip: '立即同步最新線上官方費率',
    liveTpsLabel: '即時生成 TPS',
    peakLabel: '峰值',
    avgLabel: '平均',
    activeTokensLabel: '活躍 Token 數',
    liveCostLabel: '活躍對話累計費用',
    todayCostLabel: '今日累計費用',
    periodCostLabel: '累計預估費用',
    totalTokensLabel: '總 Token 消耗',
    vsPrevious: '較前一週期',
    inputShort: '輸入',
    cacheShort: '快取',
    outputShort: '輸出',
    costShort: '費用',
    costUnavailableTooltip: '該模型尚無公開費率，費用不可用',
    costPartialTooltip: '部分估算：不含尚無公開費率的模型',
    runningAgentsHeader: '執行與待命中的 Agent',
    liveRaceLabel: '即時競速',
    raceThinking: (count) => `${count} 思考中`,
    raceWaiting: (count) => `${count} 等待中`,
    raceSubagentsShort: (count) => `${count} 子任務`,
    raceFilterAll: '全部',
    raceFilterManual: '手動',
    raceManualWorkspace: '手動工作區',
    raceFilterAriaLabel: '依 Orcabot 篩選活躍工作階段',
    raceRulerStart: '起跑',
    raceRulerFinish: '終點',
    raceDoneBadge: '完賽',
    raceThinkBadge: '思考',
    raceWaitBadge: '待命',
    raceBlockedBadge: '阻擋',
    sessionsGroupToday: '今天',
    sessionsGroupEarlier: '較早',
    statsTokenMixLabel: 'TOKEN 組成',
    statsSourceMixLabel: '來源佔比',
    subagentsHeader: 'Subagent 工作階段',
    backgroundTasksHeader: '背景任務',
    reasoningLabel: '推理等級',
    reasoningNotRecorded: '—',
    clickToInspectHint: '點擊查看即時 I/O 波形',
    focusTerminalTooltip: '跳轉至終端',
    outputStreamLabel: '模型輸出 · 回覆速度',
    inputStreamLabel: '送入模型 · 上下文速度',
    live1sBadge: '1s 即時',
    noLiveAgents: '目前沒有正在活動的 Agent Session',
    noSessionsInWorktree: '當前專案 Worktree 尚無對話紀錄',
    noSessionsAll: '尚無對話紀錄',
    noPeriodData: '此統計區間內尚無 Token 消耗紀錄',
    sessionsCountSuffix: '個對話',
    sessionsScopeAriaLabel: '選擇對話範圍',
    sessionsSortAriaLabel: '選擇對話排序方式',
    sessionsSortNewest: '最新',
    sessionsSortCost: '花費',
    sortedNewestHint: '由新到舊排序',
    sortedCostHint: '依花費由高到低排序',
    worktreePrefix: '專案 / Worktree',
    allWorkspacesLabel: '全機工作區',
    allWorkspacesFallback: '未聚焦特定 Worktree（顯示全部）',
    chartHourHeader: '今日各小時分佈（00:00–24:00）',
    chartWeekHeader: '近 7 天分佈趨勢',
    chartMonthHeader: '近 30 天 Token 熱力圖',
    chartDayTotal: '當日合計',
    chartActiveDays: '活躍天數',
    chartDailyAverage: '日均',
    chartPeakDay: '最高一天',
    heatmapWeekdays: ['一', '二', '三', '四', '五', '六', '日'],
    heatmapLess: '少',
    heatmapMore: '多',
    chartAllHeader: '全部歷史按月分佈趨勢',
    byAgentHeader: '各 Agent 消耗、費用與 TPS',
    byModelHeader: '各模型消耗、費用與 TPS',
    byProjectHeader: '各專案消耗與費用',
    byBotHeader: '各 Orcabot 消耗與費用',
    pricingOnline: '線上即時費率',
    pricingCached: '快取費率',
    pricingBuiltin: '內建基準費率',
    pricingModelsLoaded: (count) => `${count} 個模型價格已載入`,
    pricingModelsTooltip: '這是系統已知價格的模型數量，不是目前正在使用的模型數量。',
    justNow: '剛剛',
    minutesAgo: (m) => `${m} 分鐘前`,
    hoursAgo: (h) => `${h} 小時前`,
    daysAgo: (d) => `${d} 天前`,
    activeBadge: '進行中',
    quota5hLabel: '5 小時視窗',
    quotaWeeklyLabel: '每週 (7d)',
    quotaUsedLabel: '已用',
    quotaResetsIn: (countdown) => `${countdown}後重置`,
    quotaResetSoon: '即將重置',
    quotaNotApplicable: '不適用',
    quotaWeeklyOnlyHint: '僅含每週額度 · 無 5 小時上限',
    quotaResetCredits: (count) => `${count} 次重置額度`,
    quotaNextExpiry: (when) => `到期 ${when}`,
    allTimeArchiveNote: (date) => `已固化 ${date} 之前的歷史 · 每日自動更新`,
    allTimeLoading: '正在載入並固化歷史用量…',
    hostSwitchAriaLabel: '切換主機',
    hostLocal: '本機',
    hostConnecting: (name) => `正在連線到 ${name}…`,
    hostUnreachable: (name) => `無法連線到 ${name}，請確認該主機的 Orca 桌面版已開啟`,
    hostNotInstalled: (name) => `${name} 未安裝 Token Meter`,
    hostNoData: (name) =>
      `${name} 上的 Token Meter 沒有提供用量資料，請更新到 0.5.0 以上，並在外掛設定中開啟與配對電腦共用`,
    hostAllTimeMissing: (name) => `${name} 尚無全部時間的統計，請先在該主機上開啟一次「全部」`,
    hostStaleSince: (time) => `顯示 ${time} 的資料`,
    quotaLocalUsage5h: '本機 5h',
    quotaLocalUsage7d: '本機 7d',
    quotaTurnsShort: (count) => `${count} 輪`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: '官方方案額度不可用',
    quotaLocalOnlyLabel: '僅本機',
    quotaLocalOnlyHint:
      'Orca 未提供 Antigravity 官方額度（Orca 版本較舊、尚未登入 agy 或已停用追蹤），改為顯示本機用量。',
    quotaActivity5hLabel: '5 小時活動',
    quotaDaily7dLabel: '7 日每日',
    quotaModelMix7dLabel: '7 日模型比例',
    quotaCacheHitRate: (pct) => `快取命中 ${pct}%`,
    quotaBarInterval: '每 30 分鐘',
    quotaTodayLabel: '今天',
    quotaDailyAvg: (tokens) => `${tokens} / 日`,
    quotaModelOtherLabel: '其他',
    quotaErrorLabel: '額度讀取失敗',
    quotaLoadingLabel: '正在取得即時額度…',
    quotaSourceOff: '額度追蹤已關閉',
    quotaNoDataLabel: '尚未載入額度資料',
    quotaSourceLive: '即時額度',
    quotaSourceCache: '快取額度',
    quotaSourceLoading: '同步額度中…',
    quotaSourceError: '額度同步錯誤',
    quotaRefreshAction: '重新整理',
    quotaOtherAccounts: '帳號列表',
    quotaActiveAccountBadge: '使用中',
    quotaStatusOk: '正常',
    states: {
      working: '執行中',
      waiting: '待命中',
      blocked: '等待授權',
      done: '已完成'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  },
  'zh-CN': {
    appTitle: 'Token 用量计',
    tabs: {
      live: '实时监控',
      sessions: '当前 Worktree 对话',
      day: '今日统计',
      week: '本周统计',
      month: '本月统计',
      all: '全部统计',
      quotas: '额度监控'
    },
    navShort: {
      live: '实时',
      sessions: '对话',
      day: '今日',
      week: '本周',
      month: '本月',
      all: '全部',
      quotas: '额度',
      stats: '统计'
    },
    breakdownModes: {
      agent: 'Agent',
      model: '模型',
      project: '项目',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: '实时 Agent 状态、模型与 I/O 脉冲速率',
      sessions: '按左侧聚焦项目与 Worktree 从新到旧排列',
      day: '今日 24 小时累计 Token 与费用',
      week: '近 7 天累计趋势与 Agent 占比',
      month: '近 30 天累计趋势与 Agent 占比',
      all: '全部历史累计趋势与 Agent 占比',
      quotas: 'Codex、Antigravity 与 Claude 的 5 小时及每周额度'
    },
    scopeAll: '全机',
    scopeWorktree: '当前 Worktree',
    sourceFilterAll: '全部',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: '外部与 CLI',
    sourceFilterAriaLabel: '按使用来源筛选',
    provenanceOrca: 'Orca',
    provenanceExternalShort: '外部',
    provenanceExternal: '外部',
    provenanceExternalCli: '外部 CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: '在已注册工作区目录内执行的 CLI 会话（历史记录无法判定是否来自 Orca 终端）',
    refreshTooltip: '重新扫描对话记录与实时费率',
    syncPricingTooltip: '立即同步最新线上官方费率',
    liveTpsLabel: '实时生成 TPS',
    peakLabel: '峰值',
    avgLabel: '平均',
    activeTokensLabel: '活跃 Token 数',
    liveCostLabel: '活跃对话累计费用',
    todayCostLabel: '今日累计费用',
    periodCostLabel: '累计预估费用',
    totalTokensLabel: '总 Token 消耗',
    vsPrevious: '较上一周期',
    inputShort: '输入',
    cacheShort: '缓存',
    outputShort: '输出',
    costShort: '费用',
    costUnavailableTooltip: '该模型暂无公开费率，费用不可用',
    costPartialTooltip: '部分估算：不含暂无公开费率的模型',
    runningAgentsHeader: '运行与待命中的 Agent',
    liveRaceLabel: '实时竞速',
    raceThinking: (count) => `${count} 思考中`,
    raceWaiting: (count) => `${count} 等待中`,
    raceSubagentsShort: (count) => `${count} 子任务`,
    raceFilterAll: '全部',
    raceFilterManual: '手动',
    raceManualWorkspace: '手动工作区',
    raceFilterAriaLabel: '按 Orcabot 筛选活跃会话',
    raceRulerStart: '起跑',
    raceRulerFinish: '终点',
    raceDoneBadge: '完赛',
    raceThinkBadge: '思考',
    raceWaitBadge: '待命',
    raceBlockedBadge: '阻挡',
    sessionsGroupToday: '今天',
    sessionsGroupEarlier: '更早',
    statsTokenMixLabel: 'TOKEN 组成',
    statsSourceMixLabel: '来源占比',
    subagentsHeader: 'Subagent 会话',
    backgroundTasksHeader: '后台任务',
    reasoningLabel: '推理等级',
    reasoningNotRecorded: '—',
    clickToInspectHint: '点击查看实时 I/O 波形',
    focusTerminalTooltip: '跳转至终端',
    outputStreamLabel: '模型输出 · 回复速度',
    inputStreamLabel: '送入模型 · 上下文速度',
    live1sBadge: '1s 实时',
    noLiveAgents: '当前没有活动中的 Agent 会话',
    noSessionsInWorktree: '当前项目 Worktree 暂无对话记录',
    noSessionsAll: '暂无对话记录',
    noPeriodData: '该统计区间暂无 Token 消耗记录',
    sessionsCountSuffix: '个对话',
    sessionsScopeAriaLabel: '选择对话范围',
    sessionsSortAriaLabel: '选择对话排序方式',
    sessionsSortNewest: '最新',
    sessionsSortCost: '费用',
    sortedNewestHint: '按从新到旧排序',
    sortedCostHint: '按费用由高到低排序',
    worktreePrefix: '项目 / Worktree',
    allWorkspacesLabel: '全机工作区',
    allWorkspacesFallback: '未聚焦特定 Worktree（显示全部）',
    chartHourHeader: '今日各小时分布（00:00–24:00）',
    chartWeekHeader: '近 7 天分布趋势',
    chartMonthHeader: '近 30 天 Token 热力图',
    chartDayTotal: '当日合计',
    chartActiveDays: '活跃天数',
    chartDailyAverage: '日均',
    chartPeakDay: '最高一天',
    heatmapWeekdays: ['一', '二', '三', '四', '五', '六', '日'],
    heatmapLess: '少',
    heatmapMore: '多',
    chartAllHeader: '全部历史按月分布趋势',
    byAgentHeader: '各 Agent 消耗、费用与 TPS',
    byModelHeader: '各模型消耗、费用与 TPS',
    byProjectHeader: '各项目消耗与费用',
    byBotHeader: '各 Orcabot 消耗与费用',
    pricingOnline: '在线实时费率',
    pricingCached: '缓存费率',
    pricingBuiltin: '内置基准费率',
    pricingModelsLoaded: (count) => `已加载 ${count} 个模型价格`,
    pricingModelsTooltip: '这是系统已知价格的模型数量，不是当前正在使用的模型数量。',
    justNow: '刚刚',
    minutesAgo: (m) => `${m} 分钟前`,
    hoursAgo: (h) => `${h} 小时前`,
    daysAgo: (d) => `${d} 天前`,
    activeBadge: '进行中',
    quota5hLabel: '5 小时窗口',
    quotaWeeklyLabel: '每周 (7d)',
    quotaUsedLabel: '已用',
    quotaResetsIn: (countdown) => `${countdown}后重置`,
    quotaResetSoon: '即将重置',
    quotaNotApplicable: '不适用',
    quotaWeeklyOnlyHint: '仅含每周额度 · 无 5 小时上限',
    quotaResetCredits: (count) => `${count} 次重置额度`,
    quotaNextExpiry: (when) => `到期 ${when}`,
    allTimeArchiveNote: (date) => `已固化 ${date} 之前的历史 · 每日自动更新`,
    allTimeLoading: '正在加载并固化历史用量…',
    hostSwitchAriaLabel: '切换主机',
    hostLocal: '本机',
    hostConnecting: (name) => `正在连接 ${name}…`,
    hostUnreachable: (name) => `无法连接 ${name}，请确认该主机的 Orca 桌面版已打开`,
    hostNotInstalled: (name) => `${name} 未安装 Token Meter`,
    hostNoData: (name) =>
      `${name} 上的 Token Meter 没有提供用量数据，请更新到 0.5.0 或更高版本，并在插件设置中开启与配对电脑共享`,
    hostAllTimeMissing: (name) => `${name} 还没有全部时间的统计，请先在该主机上打开一次“全部”`,
    hostStaleSince: (time) => `当前显示 ${time} 的数据`,
    quotaLocalUsage5h: '本地 5h',
    quotaLocalUsage7d: '本地 7d',
    quotaTurnsShort: (count) => `${count} 轮`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: '官方方案额度不可用',
    quotaLocalOnlyLabel: '仅本机',
    quotaLocalOnlyHint:
      'Orca 未提供 Antigravity 官方额度（Orca 版本较旧、尚未登录 agy 或已停用追踪），改为显示本地用量。',
    quotaActivity5hLabel: '5 小时活动',
    quotaDaily7dLabel: '7 日每日',
    quotaModelMix7dLabel: '7 日模型占比',
    quotaCacheHitRate: (pct) => `缓存命中 ${pct}%`,
    quotaBarInterval: '每 30 分钟',
    quotaTodayLabel: '今天',
    quotaDailyAvg: (tokens) => `${tokens} / 天`,
    quotaModelOtherLabel: '其他',
    quotaErrorLabel: '额度读取失败',
    quotaLoadingLabel: '正在获取实时额度…',
    quotaSourceOff: '额度跟踪已关闭',
    quotaNoDataLabel: '尚未加载额度数据',
    quotaSourceLive: '实时额度',
    quotaSourceCache: '缓存额度',
    quotaSourceLoading: '同步额度中…',
    quotaSourceError: '额度同步错误',
    quotaRefreshAction: '刷新',
    quotaOtherAccounts: '账号列表',
    quotaActiveAccountBadge: '使用中',
    quotaStatusOk: '正常',
    states: {
      working: '运行中',
      waiting: '待命中',
      blocked: '等待确认',
      done: '已完成'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  },
  en: {
    appTitle: 'Token Meter',
    tabs: {
      live: 'Live Monitor',
      sessions: 'Worktree Conversations',
      day: 'Today',
      week: 'This Week',
      month: 'This Month',
      all: 'All Time',
      quotas: 'Quotas & Limits'
    },
    navShort: {
      live: 'Live',
      sessions: 'Sessions',
      day: 'Today',
      week: 'Week',
      month: 'Month',
      all: 'All',
      quotas: 'Quotas',
      stats: 'Stats'
    },
    breakdownModes: {
      agent: 'Agent',
      model: 'Model',
      project: 'Project',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: 'Active agents, provider models & live I/O telemetry',
      sessions: 'Focused project & worktree sessions sorted newest first',
      day: '24-hour token consumption & estimated spend',
      week: 'Last 7 days trend & agent breakdown',
      month: 'Last 30 days trend & agent breakdown',
      all: 'All-time cumulative trend & agent breakdown',
      quotas: '5-hour & weekly plan limits across Codex, Antigravity & Claude'
    },
    scopeAll: 'All Machine',
    scopeWorktree: 'Worktree',
    sourceFilterAll: 'All',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: 'External & CLI',
    sourceFilterAriaLabel: 'Filter usage by source',
    provenanceOrca: 'Orca',
    provenanceExternalShort: 'Ext',
    provenanceExternal: 'External',
    provenanceExternalCli: 'External CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: 'CLI sessions run inside a registered workspace directory (terminal host indeterminate for historical runs)',
    refreshTooltip: 'Rescan transcripts & live pricing',
    syncPricingTooltip: 'Sync latest online official model rates',
    liveTpsLabel: 'LIVE TPS',
    peakLabel: 'Peak',
    avgLabel: 'Avg',
    activeTokensLabel: 'ACTIVE TOKENS',
    liveCostLabel: 'ACTIVE SESSION COST',
    todayCostLabel: 'TODAY COST',
    periodCostLabel: 'EST. COST',
    totalTokensLabel: 'TOTAL TOKENS',
    vsPrevious: 'vs prior period',
    inputShort: 'In',
    cacheShort: 'Cache',
    outputShort: 'Out',
    costShort: 'Cost',
    costUnavailableTooltip: 'Cost unavailable (unknown model rate)',
    costPartialTooltip: 'Partial estimate: excludes models with unavailable pricing',
    runningAgentsHeader: 'ACTIVE & RECENT AGENTS',
    liveRaceLabel: 'LIVE RACE',
    raceThinking: (count) => `${count} thinking`,
    raceWaiting: (count) => `${count} waiting`,
    raceSubagentsShort: (count) => `${count} sub`,
    raceFilterAll: 'All',
    raceFilterManual: 'Manual',
    raceManualWorkspace: 'Manual workspace',
    raceFilterAriaLabel: 'Filter active sessions by Orcabot',
    raceRulerStart: 'START',
    raceRulerFinish: 'FINISH',
    raceDoneBadge: 'DONE',
    raceThinkBadge: 'THINK',
    raceWaitBadge: 'WAIT',
    raceBlockedBadge: 'BLOCK',
    sessionsGroupToday: 'TODAY',
    sessionsGroupEarlier: 'EARLIER',
    statsTokenMixLabel: 'TOKEN MIX',
    statsSourceMixLabel: 'SOURCE MIX',
    subagentsHeader: 'SUBAGENT SESSIONS',
    backgroundTasksHeader: 'BACKGROUND TASKS',
    reasoningLabel: 'REASONING',
    reasoningNotRecorded: '—',
    clickToInspectHint: 'Click to inspect live I/O telemetry',
    focusTerminalTooltip: 'Focus terminal',
    outputStreamLabel: 'MODEL OUTPUT · REPLY RATE',
    inputStreamLabel: 'MODEL INPUT · CONTEXT RATE',
    live1sBadge: '1s LIVE',
    noLiveAgents: 'No active agent sessions right now',
    noSessionsInWorktree: 'No conversations recorded in this project worktree yet',
    noSessionsAll: 'No conversations recorded yet',
    noPeriodData: 'No token usage recorded in this window',
    sessionsCountSuffix: 'conversations',
    sessionsScopeAriaLabel: 'Filter conversations by scope',
    sessionsSortAriaLabel: 'Sort conversations',
    sessionsSortNewest: 'Newest',
    sessionsSortCost: 'Cost',
    sortedNewestHint: 'Sorted newest to oldest',
    sortedCostHint: 'Sorted highest cost first',
    worktreePrefix: 'Project / Worktree',
    allWorkspacesLabel: 'All workspaces',
    allWorkspacesFallback: 'All workspaces',
    chartHourHeader: 'TODAY BY HOUR (00:00–24:00)',
    chartWeekHeader: 'LAST 7 DAYS',
    chartMonthHeader: 'TOKENS PER DAY, LAST 30 DAYS',
    chartDayTotal: 'Day total',
    chartActiveDays: 'Active days',
    chartDailyAverage: 'Daily average',
    chartPeakDay: 'Peak day',
    heatmapWeekdays: ['M', 'T', 'W', 'T', 'F', 'S', 'S'],
    heatmapLess: 'Less',
    heatmapMore: 'More',
    chartAllHeader: 'ALL TIME BY MONTH',
    byAgentHeader: 'BY AGENT · TOKENS, COST & TPS',
    byModelHeader: 'BY MODEL · TOKENS, COST & TPS',
    byProjectHeader: 'BY PROJECT · TOKENS & COST',
    byBotHeader: 'BY ORCABOT · TOKENS & COST',
    pricingOnline: 'Live online rates',
    pricingCached: 'Cached rates',
    pricingBuiltin: 'Baseline rates',
    pricingModelsLoaded: (count) => `${count} model prices loaded`,
    pricingModelsTooltip: 'The number of models with known prices, not the number of models currently in use.',
    justNow: 'Just now',
    minutesAgo: (m) => `${m}m ago`,
    hoursAgo: (h) => `${h}h ago`,
    daysAgo: (d) => `${d}d ago`,
    activeBadge: 'active',
    quota5hLabel: '5h Window',
    quotaWeeklyLabel: 'Weekly (7d)',
    quotaUsedLabel: 'used',
    quotaResetsIn: (countdown) => `Resets in ${countdown}`,
    quotaResetSoon: 'Resetting soon',
    quotaNotApplicable: 'N/A',
    quotaWeeklyOnlyHint: 'Weekly-only plan · No 5h limit',
    quotaResetCredits: (count) => `${count} reset credits`,
    quotaNextExpiry: (when) => `exp ${when}`,
    allTimeArchiveNote: (date) => `Frozen before ${date} · updates daily`,
    allTimeLoading: 'Loading all-time archive…',
    hostSwitchAriaLabel: 'Switch host',
    hostLocal: 'This device',
    hostConnecting: (name) => `Connecting to ${name}…`,
    hostUnreachable: (name) => `Cannot reach ${name}. Check that the Orca desktop app is open there`,
    hostNotInstalled: (name) => `Token Meter is not installed on ${name}`,
    hostNoData: (name) =>
      `Token Meter on ${name} shares no usage. Update it to 0.5.0 or later and keep sharing with paired computers on in its settings`,
    hostAllTimeMissing: (name) => `${name} has no all-time statistics yet. Open All once on that host`,
    hostStaleSince: (time) => `Showing data from ${time}`,
    quotaLocalUsage5h: 'Local 5h',
    quotaLocalUsage7d: 'Local 7d',
    quotaTurnsShort: (count) => `${count} turns`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: 'Official quota unavailable',
    quotaLocalOnlyLabel: 'Local only',
    quotaLocalOnlyHint:
      'No official Antigravity quota from Orca (older Orca, agy not signed in, or tracking disabled) — showing local usage.',
    quotaActivity5hLabel: '5H ACTIVITY',
    quotaDaily7dLabel: '7D DAILY',
    quotaModelMix7dLabel: '7D MODEL MIX',
    quotaCacheHitRate: (pct) => `Cache hit ${pct}%`,
    quotaBarInterval: '30m / bar',
    quotaTodayLabel: 'Today',
    quotaDailyAvg: (tokens) => `${tokens} / day`,
    quotaModelOtherLabel: 'Other',
    quotaErrorLabel: 'Quota check failed',
    quotaLoadingLabel: 'Checking provider quotas…',
    quotaSourceOff: 'Quota tracking is off',
    quotaNoDataLabel: 'Quota telemetry not loaded yet',
    quotaSourceLive: 'Live quotas',
    quotaSourceCache: 'Cached quotas',
    quotaSourceLoading: 'Syncing quotas…',
    quotaSourceError: 'Quota sync error',
    quotaRefreshAction: 'Refresh',
    quotaOtherAccounts: 'Accounts',
    quotaActiveAccountBadge: 'active',
    quotaStatusOk: 'OK',
    states: {
      working: 'working',
      waiting: 'waiting',
      blocked: 'blocked',
      done: 'done'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  },
  ja: {
    appTitle: 'Token Meter',
    tabs: {
      live: 'ライブ監視',
      sessions: '会話セッション',
      day: '今日',
      week: '週間',
      month: '月間',
      all: '全期間',
      quotas: 'クォータ'
    },
    navShort: {
      live: 'ライブ',
      sessions: '会話',
      day: '今日',
      week: '週間',
      month: '月間',
      all: '全期間',
      quotas: '枠',
      stats: '統計'
    },
    breakdownModes: {
      agent: 'Agent',
      model: 'モデル',
      project: 'プロジェクト',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: '実行中エージェント・モデル・I/O ストリーム',
      sessions: '選択中のプロジェクト＆ワークツリーの会話（新しい順）',
      day: '過去24時間のトークン消費と推定コスト',
      week: '過去7日間の推移とエージェント別内訳',
      month: '過去30日間の推移とエージェント別内訳',
      all: '全期間の累計推移とエージェント別内訳',
      quotas: 'Codex・Antigravity・Claude の5時間／週間利用枠'
    },
    scopeAll: 'マシン全体',
    scopeWorktree: 'ワークツリー',
    sourceFilterAll: 'すべて',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: '外部・CLI',
    sourceFilterAriaLabel: '使用元で絞り込み',
    provenanceOrca: 'Orca',
    provenanceExternalShort: '外部',
    provenanceExternal: '外部',
    provenanceExternalCli: '外部 CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: '登録済みワークスペース内で実行された CLI セッション（過去の履歴では Orca 端末か外部端末かを判別不可）',
    refreshTooltip: 'ログと最新料金を再スキャン',
    syncPricingTooltip: '最新の公式モデル料金を同期',
    liveTpsLabel: 'リアルタイム TPS',
    peakLabel: 'ピーク',
    avgLabel: '平均',
    activeTokensLabel: 'アクティブトークン',
    liveCostLabel: 'アクティブセッション累計費用',
    todayCostLabel: '今日累計費用',
    periodCostLabel: '推定コスト',
    totalTokensLabel: '合計トークン',
    vsPrevious: '前期間比',
    inputShort: '入力',
    cacheShort: 'キャッシュ',
    outputShort: '出力',
    costShort: '費用',
    costUnavailableTooltip: 'このモデルの料金情報が不明のため費用を計算できません',
    costPartialTooltip: '一部推計：料金不明のモデルは含まれていません',
    runningAgentsHeader: '稼働中・待機中のエージェント',
    liveRaceLabel: 'ライブレース',
    raceThinking: (count) => `${count} 思考中`,
    raceWaiting: (count) => `${count} 待機中`,
    raceSubagentsShort: (count) => `サブ ${count}`,
    raceFilterAll: 'すべて',
    raceFilterManual: '手動',
    raceManualWorkspace: '手動ワークスペース',
    raceFilterAriaLabel: 'Orcabot でアクティブセッションを絞り込み',
    raceRulerStart: 'START',
    raceRulerFinish: 'FINISH',
    raceDoneBadge: '完了',
    raceThinkBadge: '思考',
    raceWaitBadge: '待機',
    raceBlockedBadge: '停止',
    sessionsGroupToday: '今日',
    sessionsGroupEarlier: '以前',
    statsTokenMixLabel: 'トークン構成',
    statsSourceMixLabel: 'ソース構成',
    subagentsHeader: 'サブエージェント セッション',
    backgroundTasksHeader: 'バックグラウンドタスク',
    reasoningLabel: '推論レベル',
    reasoningNotRecorded: '—',
    clickToInspectHint: 'クリックでライブ I/O を表示',
    focusTerminalTooltip: '端末へ移動',
    outputStreamLabel: 'モデル出力 · 返信速度',
    inputStreamLabel: 'モデル入力 · コンテキスト速度',
    live1sBadge: '1s LIVE',
    noLiveAgents: '現在稼働中のエージェントはありません',
    noSessionsInWorktree: 'このプロジェクトのワークツリーには会話履歴がありません',
    noSessionsAll: '会話履歴がありません',
    noPeriodData: 'この期間のトークン記録はありません',
    sessionsCountSuffix: '件の会話',
    sessionsScopeAriaLabel: '会話の範囲を切り替え',
    sessionsSortAriaLabel: '会話の並び替え',
    sessionsSortNewest: '最新',
    sessionsSortCost: 'コスト',
    sortedNewestHint: '新しい順',
    sortedCostHint: 'コストが高い順',
    worktreePrefix: 'プロジェクト',
    allWorkspacesLabel: 'すべてのワークスペース',
    allWorkspacesFallback: 'すべてのワークスペース',
    chartHourHeader: '時間帯別推移（00:00–24:00）',
    chartWeekHeader: '過去7日間の推移',
    chartMonthHeader: '過去30日間のトークン量',
    chartDayTotal: '1日合計',
    chartActiveDays: '利用日数',
    chartDailyAverage: '1日平均',
    chartPeakDay: '最多の日',
    heatmapWeekdays: ['月', '火', '水', '木', '金', '土', '日'],
    heatmapLess: '少',
    heatmapMore: '多',
    chartAllHeader: '全期間の月別推移',
    byAgentHeader: 'エージェント別内訳・費用・TPS',
    byModelHeader: 'モデル別内訳・費用・TPS',
    byProjectHeader: 'プロジェクト別内訳・費用',
    byBotHeader: 'Orcabot 別内訳・費用',
    pricingOnline: 'オンライン最新料金',
    pricingCached: 'キャッシュ料金',
    pricingBuiltin: '標準料金',
    pricingModelsLoaded: (count) => `${count} 個のモデル料金を読み込み済み`,
    pricingModelsTooltip: '価格が登録されているモデル数です。現在使用中のモデル数ではありません。',
    justNow: 'たった今',
    minutesAgo: (m) => `${m}分前`,
    hoursAgo: (h) => `${h}時間前`,
    daysAgo: (d) => `${d}日前`,
    activeBadge: '実行中',
    quota5hLabel: '5時間枠',
    quotaWeeklyLabel: '週間 (7d)',
    quotaUsedLabel: '使用済',
    quotaResetsIn: (countdown) => `あと ${countdown}`,
    quotaResetSoon: 'まもなくリセット',
    quotaNotApplicable: '対象外',
    quotaWeeklyOnlyHint: '週間プランのみ · 5時間枠なし',
    quotaResetCredits: (count) => `リセット枠 ${count}`,
    quotaNextExpiry: (when) => `期限 ${when}`,
    allTimeArchiveNote: (date) => `${date} より前の履歴を確定済み · 毎日更新`,
    allTimeLoading: '全期間の履歴を読み込み中…',
    hostSwitchAriaLabel: 'ホストを切り替え',
    hostLocal: 'この端末',
    hostConnecting: (name) => `${name} に接続中…`,
    hostUnreachable: (name) => `${name} に接続できません。そのホストで Orca デスクトップ版が起動しているか確認してください`,
    hostNotInstalled: (name) => `${name} に Token Meter がインストールされていません`,
    hostNoData: (name) =>
      `${name} の Token Meter から使用量が共有されていません。0.5.0 以降に更新し、プラグイン設定でペアリング済みコンピューターとの共有を有効にしてください`,
    hostAllTimeMissing: (name) => `${name} には全期間の統計がまだありません。そのホストで「すべて」を一度開いてください`,
    hostStaleSince: (time) => `${time} のデータを表示中`,
    quotaLocalUsage5h: 'ローカル 5h',
    quotaLocalUsage7d: 'ローカル 7d',
    quotaTurnsShort: (count) => `${count} 回`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: '公式クォータ利用不可',
    quotaLocalOnlyLabel: 'ローカルのみ',
    quotaLocalOnlyHint:
      'Orca から Antigravity 公式クォータを取得できません（古い Orca、agy 未サインイン、または追跡オフ）。ローカル使用量を表示中。',
    quotaActivity5hLabel: '5時間アクティビティ',
    quotaDaily7dLabel: '7日デイリー',
    quotaModelMix7dLabel: '7日モデル比率',
    quotaCacheHitRate: (pct) => `キャッシュ ${pct}%`,
    quotaBarInterval: '30分 / バー',
    quotaTodayLabel: '今日',
    quotaDailyAvg: (tokens) => `${tokens} / 日`,
    quotaModelOtherLabel: 'その他',
    quotaErrorLabel: 'クォータ取得エラー',
    quotaLoadingLabel: 'クォータを取得中…',
    quotaSourceOff: 'クォータの追跡はオフです',
    quotaNoDataLabel: 'クォータ未読み込み',
    quotaSourceLive: 'ライブ枠',
    quotaSourceCache: 'キャッシュ枠',
    quotaSourceLoading: '同期中…',
    quotaSourceError: '同期エラー',
    quotaRefreshAction: '更新',
    quotaOtherAccounts: 'アカウント',
    quotaActiveAccountBadge: '有効',
    quotaStatusOk: '正常',
    states: {
      working: '実行中',
      waiting: '待機中',
      blocked: '承認待ち',
      done: '完了'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  },
  ko: {
    appTitle: 'Token Meter',
    tabs: {
      live: '실시간 모니터',
      sessions: '워크트리 대화',
      day: '오늘',
      week: '주간',
      month: '월간',
      all: '전체',
      quotas: '할당량'
    },
    navShort: {
      live: '실시간',
      sessions: '대화',
      day: '오늘',
      week: '주간',
      month: '월간',
      all: '전체',
      quotas: '한도',
      stats: '통계'
    },
    breakdownModes: {
      agent: 'Agent',
      model: '모델',
      project: '프로젝트',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: '실행 중인 에이전트, 모델 및 실시간 I/O 파형',
      sessions: '선택된 프로젝트 및 워크트리 대화 목록 (최신순)',
      day: '오늘 24시간 토큰 사용량 및 예상 비용',
      week: '최근 7일 추이 및 에이전트별 비중',
      month: '최근 30일 추이 및 에이전트별 비중',
      all: '전체 기간 누적 추이 및 에이전트별 비중',
      quotas: 'Codex, Antigravity, Claude의 5시간 및 주간 한도'
    },
    scopeAll: '전체 기기',
    scopeWorktree: '워크트리',
    sourceFilterAll: '전체',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: '외부 및 CLI',
    sourceFilterAriaLabel: '사용 출처별 필터',
    provenanceOrca: 'Orca',
    provenanceExternalShort: '외부',
    provenanceExternal: '외부',
    provenanceExternalCli: '외부 CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: '등록된 워크스페이스 디렉터리에서 실행된 CLI 세션(과거 기록은 Orca 터미널 여부를 판별할 수 없음)',
    refreshTooltip: '세션 기록 및 실시간 요금 새로고침',
    syncPricingTooltip: '최신 공식 모델 요금 동기화',
    liveTpsLabel: '실시간 TPS',
    peakLabel: '최대',
    avgLabel: '평균',
    activeTokensLabel: '활성 토큰',
    liveCostLabel: '활성 세션 누적 비용',
    todayCostLabel: '오늘 누적 비용',
    periodCostLabel: '예상 비용',
    totalTokensLabel: '총 토큰',
    vsPrevious: '이전 기간 대비',
    inputShort: '입력',
    cacheShort: '캐시',
    outputShort: '출력',
    costShort: '비용',
    costUnavailableTooltip: '이 모델의 요금 정보가 없어 비용을 계산할 수 없습니다',
    costPartialTooltip: '부분 추정치: 요금 정보가 없는 모델은 제외되었습니다',
    runningAgentsHeader: '실행 및 대기 중인 에이전트',
    liveRaceLabel: '실시간 레이스',
    raceThinking: (count) => `${count} 생각 중`,
    raceWaiting: (count) => `${count} 대기 중`,
    raceSubagentsShort: (count) => `서브 ${count}`,
    raceFilterAll: '전체',
    raceFilterManual: '수동',
    raceManualWorkspace: '수동 워크스페이스',
    raceFilterAriaLabel: 'Orcabot별 활성 세션 필터',
    raceRulerStart: '출발',
    raceRulerFinish: '결승',
    raceDoneBadge: '완료',
    raceThinkBadge: '사고',
    raceWaitBadge: '대기',
    raceBlockedBadge: '차단',
    sessionsGroupToday: '오늘',
    sessionsGroupEarlier: '이전',
    statsTokenMixLabel: '토큰 구성',
    statsSourceMixLabel: '소스 구성',
    subagentsHeader: '서브에이전트 세션',
    backgroundTasksHeader: '백그라운드 작업',
    reasoningLabel: '추론 레벨',
    reasoningNotRecorded: '—',
    clickToInspectHint: '클릭하여 실시간 I/O 파형 보기',
    focusTerminalTooltip: '터미널로 이동',
    outputStreamLabel: '모델 출력 · 응답 속도',
    inputStreamLabel: '모델 입력 · 컨텍스트 속도',
    live1sBadge: '1s LIVE',
    noLiveAgents: '현재 활성화된 에이전트 세션이 없습니다',
    noSessionsInWorktree: '현재 프로젝트 워크트리에 대화 기록이 없습니다',
    noSessionsAll: '기록된 대화가 없습니다',
    noPeriodData: '이 기간에 기록된 토큰 사용량이 없습니다',
    sessionsCountSuffix: '개 대화',
    sessionsScopeAriaLabel: '대화 범위 선택',
    sessionsSortAriaLabel: '대화 정렬 기준',
    sessionsSortNewest: '최신순',
    sessionsSortCost: '비용순',
    sortedNewestHint: '최신순 정렬',
    sortedCostHint: '비용 높은 순 정렬',
    worktreePrefix: '프로젝트',
    allWorkspacesLabel: '전체 워크스페이스',
    allWorkspacesFallback: '전체 워크스페이스',
    chartHourHeader: '시간대별 분포 (00:00–24:00)',
    chartWeekHeader: '최근 7일 추이',
    chartMonthHeader: '최근 30일 토큰 사용량',
    chartDayTotal: '일일 합계',
    chartActiveDays: '사용 일수',
    chartDailyAverage: '일평균',
    chartPeakDay: '최다 사용일',
    heatmapWeekdays: ['월', '화', '수', '목', '금', '토', '일'],
    heatmapLess: '적음',
    heatmapMore: '많음',
    chartAllHeader: '전체 기간 월별 추이',
    byAgentHeader: '에이전트별 토큰 · 비용 · TPS',
    byModelHeader: '모델별 토큰 · 비용 · TPS',
    byProjectHeader: '프로젝트별 토큰 · 비용',
    byBotHeader: 'Orcabot별 토큰 · 비용',
    pricingOnline: '실시간 온라인 요금',
    pricingCached: '캐시된 요금',
    pricingBuiltin: '기본 요금',
    pricingModelsLoaded: (count) => `${count}개 모델 가격 로드됨`,
    pricingModelsTooltip: '가격을 알고 있는 모델 수이며, 현재 사용 중인 모델 수가 아닙니다.',
    justNow: '방금 전',
    minutesAgo: (m) => `${m}분 전`,
    hoursAgo: (h) => `${h}시간 전`,
    daysAgo: (d) => `${d}일 전`,
    activeBadge: '활성',
    quota5hLabel: '5시간 창',
    quotaWeeklyLabel: '주간 (7d)',
    quotaUsedLabel: '사용',
    quotaResetsIn: (countdown) => `${countdown} 후 초기화`,
    quotaResetSoon: '곧 초기화',
    quotaNotApplicable: '해당 없음',
    quotaWeeklyOnlyHint: '주간 전용 플랜 · 5시간 한도 없음',
    quotaResetCredits: (count) => `리셋 크레딧 ${count}`,
    quotaNextExpiry: (when) => `만료 ${when}`,
    allTimeArchiveNote: (date) => `${date} 이전 기록 고정됨 · 매일 업데이트`,
    allTimeLoading: '전체 기록을 불러오는 중…',
    hostSwitchAriaLabel: '호스트 전환',
    hostLocal: '이 기기',
    hostConnecting: (name) => `${name}에 연결 중…`,
    hostUnreachable: (name) => `${name}에 연결할 수 없습니다. 해당 호스트에서 Orca 데스크톱 앱이 열려 있는지 확인하세요`,
    hostNotInstalled: (name) => `${name}에 Token Meter가 설치되어 있지 않습니다`,
    hostNoData: (name) =>
      `${name}의 Token Meter가 사용량을 공유하지 않습니다. 0.5.0 이상으로 업데이트하고 플러그인 설정에서 페어링된 컴퓨터와의 공유를 켜세요`,
    hostAllTimeMissing: (name) => `${name}에 전체 기간 통계가 아직 없습니다. 해당 호스트에서 전체 탭을 한 번 여세요`,
    hostStaleSince: (time) => `${time} 데이터 표시 중`,
    quotaLocalUsage5h: '로컬 5h',
    quotaLocalUsage7d: '로컬 7d',
    quotaTurnsShort: (count) => `${count} 턴`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: '공식 할당량 사용 불가',
    quotaLocalOnlyLabel: '로컬만',
    quotaLocalOnlyHint:
      'Orca에서 Antigravity 공식 할당량을 가져올 수 없습니다(구버전 Orca, agy 미로그인 또는 추적 꺼짐). 로컬 사용량을 표시합니다.',
    quotaActivity5hLabel: '5시간 활동',
    quotaDaily7dLabel: '7일 일별',
    quotaModelMix7dLabel: '7일 모델 비율',
    quotaCacheHitRate: (pct) => `캐시 적중 ${pct}%`,
    quotaBarInterval: '30분 / 막대',
    quotaTodayLabel: '오늘',
    quotaDailyAvg: (tokens) => `${tokens} / 일`,
    quotaModelOtherLabel: '기타',
    quotaErrorLabel: '할당량 조회 오류',
    quotaLoadingLabel: '할당량 확인 중…',
    quotaSourceOff: '할당량 추적이 꺼져 있습니다',
    quotaNoDataLabel: '할당량 데이터 없음',
    quotaSourceLive: '실시간 한도',
    quotaSourceCache: '캐시된 한도',
    quotaSourceLoading: '동기화 중…',
    quotaSourceError: '동기화 오류',
    quotaRefreshAction: '새로고침',
    quotaOtherAccounts: '계정 목록',
    quotaActiveAccountBadge: '활성',
    quotaStatusOk: '정상',
    states: {
      working: '작업 중',
      waiting: '대기 중',
      blocked: '승인 대기',
      done: '완료'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  },
  cs: {
    appTitle: 'Token Meter',
    tabs: {
      live: 'Živý přehled',
      sessions: 'Konverzace worktree',
      day: 'Dnes',
      week: 'Tento týden',
      month: 'Tento měsíc',
      all: 'Celkem',
      quotas: 'Kvóty a limity'
    },
    navShort: {
      live: 'Živě',
      sessions: 'Relace',
      day: 'Dnes',
      week: 'Týden',
      month: 'Měsíc',
      all: 'Vše',
      quotas: 'Kvóty',
      stats: 'Statistiky'
    },
    breakdownModes: {
      agent: 'Agent',
      model: 'Model',
      project: 'Projekt',
      bot: 'Orcabot'
    },
    tabSubtitles: {
      live: 'Aktivní agenti, modely a živá I/O telemetrie',
      sessions: 'Relace vybraného projektu a worktree, od nejnovějších',
      day: 'Spotřeba tokenů a odhad nákladů za 24 hodin',
      week: 'Trend za posledních 7 dní a rozpad podle agentů',
      month: 'Trend za posledních 30 dní a rozpad podle agentů',
      all: 'Celkový trend a rozpad podle agentů',
      quotas: '5hodinové a týdenní limity plánů Codex, Antigravity a Claude'
    },
    scopeAll: 'Celý počítač',
    scopeWorktree: 'Worktree',
    sourceFilterAll: 'Vše',
    sourceFilterOrca: 'Orca',
    sourceFilterExternal: 'Externí a CLI',
    sourceFilterAriaLabel: 'Filtrovat využití podle zdroje',
    provenanceOrca: 'Orca',
    provenanceExternalShort: 'Ext',
    provenanceExternal: 'Externí',
    provenanceExternalCli: 'Externí CLI',
    provenanceCli: 'CLI',
    provenanceCliTooltip: 'CLI relace spuštěné v registrovaném pracovním prostoru (u historických běhů nelze určit hostitelský terminál)',
    refreshTooltip: 'Znovu prohledat přepisy a aktuální ceny',
    syncPricingTooltip: 'Synchronizovat nejnovější oficiální ceny modelů',
    liveTpsLabel: 'ŽIVÉ TPS',
    peakLabel: 'Špička',
    avgLabel: 'Průměr',
    activeTokensLabel: 'AKTIVNÍ TOKENY',
    liveCostLabel: 'NÁKLADY AKTIVNÍCH RELACÍ',
    todayCostLabel: 'NÁKLADY DNES',
    periodCostLabel: 'ODHAD NÁKLADŮ',
    totalTokensLabel: 'TOKENY CELKEM',
    vsPrevious: 'oproti předchozímu období',
    inputShort: 'Vstup',
    cacheShort: 'Cache',
    outputShort: 'Výstup',
    costShort: 'Cena',
    costUnavailableTooltip: 'Náklady nejsou k dispozici (neznámá sazba modelu)',
    costPartialTooltip: 'Částečný odhad: nezahrnuje modely bez známé sazby',
    runningAgentsHeader: 'AKTIVNÍ A NEDÁVNÍ AGENTI',
    liveRaceLabel: 'ŽIVÝ ZÁVOD',
    raceThinking: (count) => `${count} přemýšlí`,
    raceWaiting: (count) => `${count} čeká`,
    raceSubagentsShort: (count) => `${count} sub`,
    raceFilterAll: 'Vše',
    raceFilterManual: 'Ruční',
    raceManualWorkspace: 'Ruční pracovní prostor',
    raceFilterAriaLabel: 'Filtrovat aktivní relace podle Orcabota',
    raceRulerStart: 'START',
    raceRulerFinish: 'CÍL',
    raceDoneBadge: 'HOTOVO',
    raceThinkBadge: 'MYSLÍ',
    raceWaitBadge: 'ČEKÁ',
    raceBlockedBadge: 'BLOK',
    sessionsGroupToday: 'DNES',
    sessionsGroupEarlier: 'DŘÍVE',
    statsTokenMixLabel: 'MIX TOKENŮ',
    statsSourceMixLabel: 'MIX ZDROJŮ',
    subagentsHeader: 'RELACE SUBAGENTŮ',
    backgroundTasksHeader: 'ÚLOHY NA POZADÍ',
    reasoningLabel: 'ÚROVEŇ ODVOZOVÁNÍ',
    reasoningNotRecorded: '—',
    clickToInspectHint: 'Kliknutím zobrazíte živou I/O telemetrii',
    focusTerminalTooltip: 'Přejít do terminálu',
    outputStreamLabel: 'VÝSTUP MODELU · RYCHLOST ODPOVĚDI',
    inputStreamLabel: 'VSTUP MODELU · RYCHLOST KONTEXTU',
    live1sBadge: '1s ŽIVĚ',
    noLiveAgents: 'Momentálně nejsou aktivní žádné relace agentů',
    noSessionsInWorktree: 'V tomto worktree projektu zatím nejsou žádné konverzace',
    noSessionsAll: 'Zatím nejsou zaznamenány žádné konverzace',
    noPeriodData: 'V tomto období nebyla zaznamenána žádná spotřeba tokenů',
    sessionsCountSuffix: 'konverzací',
    sessionsScopeAriaLabel: 'Přepnout rozsah konverzací',
    sessionsSortAriaLabel: 'Řazení konverzací',
    sessionsSortNewest: 'Nejnovější',
    sessionsSortCost: 'Náklady',
    sortedNewestHint: 'Seřazeno od nejnovějších',
    sortedCostHint: 'Seřazeno od nejvyšších nákladů',
    worktreePrefix: 'Projekt / Worktree',
    allWorkspacesLabel: 'Všechny pracovní prostory',
    allWorkspacesFallback: 'Všechny pracovní prostory',
    chartHourHeader: 'DNES PO HODINÁCH (00:00–24:00)',
    chartWeekHeader: 'POSLEDNÍCH 7 DNÍ',
    chartMonthHeader: 'TOKENY ZA DEN, 30 DNÍ',
    chartDayTotal: 'Celkem za den',
    chartActiveDays: 'Aktivní dny',
    chartDailyAverage: 'Denní průměr',
    chartPeakDay: 'Nejvyšší den',
    heatmapWeekdays: ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'],
    heatmapLess: 'Méně',
    heatmapMore: 'Více',
    chartAllHeader: 'CELKEM PO MĚSÍCÍCH',
    byAgentHeader: 'PODLE AGENTA · TOKENY, NÁKLADY A TPS',
    byModelHeader: 'PODLE MODELU · TOKENY, NÁKLADY A TPS',
    byProjectHeader: 'PODLE PROJEKTU · TOKENY A NÁKLADY',
    byBotHeader: 'PODLE ORCABOTA · TOKENY A NÁKLADY',
    pricingOnline: 'Aktuální online ceny',
    pricingCached: 'Ceny z cache',
    pricingBuiltin: 'Základní ceny',
    pricingModelsLoaded: (count) => `Načteno cen modelů: ${count}`,
    pricingModelsTooltip: 'Počet modelů se známou cenou, nikoli počet aktuálně používaných modelů.',
    justNow: 'Právě teď',
    minutesAgo: (m) => `před ${m} min`,
    hoursAgo: (h) => `před ${h} h`,
    daysAgo: (d) => `před ${d} d`,
    activeBadge: 'aktivní',
    quota5hLabel: '5h okno',
    quotaWeeklyLabel: 'Týdenní (7d)',
    quotaUsedLabel: 'využito',
    quotaResetsIn: (countdown) => `Reset za ${countdown}`,
    quotaResetSoon: 'Brzy se resetuje',
    quotaNotApplicable: 'Neuplatňuje se',
    quotaWeeklyOnlyHint: 'Pouze týdenní plán · bez 5h limitu',
    quotaResetCredits: (count) => `Resetovacích kreditů: ${count}`,
    quotaNextExpiry: (when) => `vyprší ${when}`,
    allTimeArchiveNote: (date) => `Historie před ${date} uzamčena · aktualizace denně`,
    allTimeLoading: 'Načítání celé historie…',
    hostSwitchAriaLabel: 'Přepnout hostitele',
    hostLocal: 'Toto zařízení',
    hostConnecting: (name) => `Připojování k ${name}…`,
    hostUnreachable: (name) => `${name} není dostupný. Ověřte, že je tam spuštěná desktopová aplikace Orca`,
    hostNotInstalled: (name) => `Na ${name} není nainstalován Token Meter`,
    hostNoData: (name) =>
      `Token Meter na ${name} nesdílí data o využití. Aktualizujte ho na verzi 0.5.0 nebo novější a v nastavení pluginu ponechte zapnuté sdílení se spárovanými počítači`,
    hostAllTimeMissing: (name) => `${name} zatím nemá celkové statistiky. Otevřete na daném hostiteli jednou záložku Vše`,
    hostStaleSince: (time) => `Zobrazena data z ${time}`,
    quotaLocalUsage5h: 'Lokálně 5h',
    quotaLocalUsage7d: 'Lokálně 7d',
    quotaTurnsShort: (count) => `${count} kol`,
    quotaRateLimitsShort: (count) => `${count} × 429`,
    quotaUnavailableLabel: 'Oficiální kvóta není dostupná',
    quotaLocalOnlyLabel: 'Pouze lokálně',
    quotaLocalOnlyHint:
      'Orca neposkytla oficiální kvótu Antigravity (starší Orca, nepřihlášený agy nebo vypnuté sledování) — zobrazuje se lokální využití.',
    quotaActivity5hLabel: 'AKTIVITA 5H',
    quotaDaily7dLabel: 'DENNĚ 7D',
    quotaModelMix7dLabel: 'MODELY 7D',
    quotaCacheHitRate: (pct) => `Cache hit ${pct}%`,
    quotaBarInterval: '30 min / sloupec',
    quotaTodayLabel: 'Dnes',
    quotaDailyAvg: (tokens) => `${tokens} / den`,
    quotaModelOtherLabel: 'Ostatní',
    quotaErrorLabel: 'Kontrola kvóty selhala',
    quotaLoadingLabel: 'Zjišťuji kvóty poskytovatelů…',
    quotaSourceOff: 'Sledování kvót je vypnuto',
    quotaNoDataLabel: 'Data o kvótách zatím nejsou načtena',
    quotaSourceLive: 'Živé kvóty',
    quotaSourceCache: 'Kvóty z cache',
    quotaSourceLoading: 'Synchronizuji kvóty…',
    quotaSourceError: 'Chyba synchronizace kvót',
    quotaRefreshAction: 'Obnovit',
    quotaOtherAccounts: 'Účty',
    quotaActiveAccountBadge: 'aktivní',
    quotaStatusOk: 'OK',
    states: {
      working: 'pracuje',
      waiting: 'čeká',
      blocked: 'blokováno',
      done: 'hotovo'
    },
    agentNames: {
      claude: 'Claude Code',
      codex: 'Codex',
      antigravity: 'Antigravity',
      gemini: 'Gemini CLI'
    }
  }
}

export function resolveLocale(bcp47: string | null | undefined): SupportedLocale {
  const tag = (bcp47 || 'en').trim().toLowerCase()
  if (tag.startsWith('zh')) {
    if (
      tag.includes('tw') ||
      tag.includes('hk') ||
      tag.includes('mo') ||
      tag.includes('hant')
    ) {
      return 'zh-TW'
    }
    return 'zh-CN'
  }
  if (tag.startsWith('ja')) return 'ja'
  if (tag.startsWith('ko')) return 'ko'
  if (tag === 'cs' || tag.startsWith('cs-') || tag.startsWith('cs_')) return 'cs'
  return 'en'
}

export function getMessages(bcp47: string | null | undefined): UiMessages {
  return MESSAGES[resolveLocale(bcp47)]
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return String(Math.round(n))
}

export function formatRateTokPerSec(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0 tok/s'
  if (rate >= 1_000_000) return `${(rate / 1_000_000).toFixed(1)}M tok/s`
  if (rate >= 10_000) return `${Math.round(rate / 1_000)}K tok/s`
  if (rate >= 1_000) return `${(rate / 1_000).toFixed(1)}K tok/s`
  if (rate >= 100) return `${Math.round(rate)} tok/s`
  return `${rate.toFixed(1)} tok/s`
}

export function formatScaleTokPerSec(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0/s'
  if (rate >= 1_000_000) return `${(rate / 1_000_000).toFixed(1)}M/s`
  if (rate >= 10_000) return `${Math.round(rate / 1_000)}K/s`
  if (rate >= 1_000) return `${(rate / 1_000).toFixed(1)}K/s`
  return `${Math.round(rate)} tok/s`
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 0.001) return '<$0.001'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  if (usd < 100) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(2)}`
}

export interface CostDisplayInput {
  costUsd: number
  costUnavailable?: boolean
  hasUnpricedCost?: boolean
}

export function formatCostDisplay(cost: CostDisplayInput): string {
  if (cost.costUnavailable) return '—'
  const formatted = formatUsd(cost.costUsd)
  return cost.hasUnpricedCost ? `${formatted}*` : formatted
}

export function getCostDisplayTooltip(cost: CostDisplayInput, msg: UiMessages): string | null {
  if (cost.costUnavailable) return msg.costUnavailableTooltip
  if (cost.hasUnpricedCost) return msg.costPartialTooltip
  return null
}

export function formatRelativeTime(tsMs: number, nowMs: number, msg: UiMessages): string {
  if (!tsMs || tsMs <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000))
  if (diffSec < 60) return msg.justNow
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return msg.minutesAgo(mins)
  const hours = Math.floor(mins / 60)
  if (hours < 24) return msg.hoursAgo(hours)
  const days = Math.floor(hours / 24)
  return msg.daysAgo(days)
}

export function formatDurationSpan(diffMs: number): string {
  if (!Number.isFinite(diffMs) || diffMs <= 0) return ''
  if (diffMs <= 60_000) return '<1m'
  const totalMins = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMins / (60 * 24))
  const hours = Math.floor((totalMins % (60 * 24)) / 60)
  const mins = totalMins % 60
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  }
  return `${mins}m`
}

export function formatElapsedDuration(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s'
  const totalSec = Math.floor(elapsedMs / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`
  return `${mins}m ${secs}s`
}

export function formatCountdown(
  targetMs: number | null | undefined,
  nowMs: number,
  msg: UiMessages
): string {
  if (!targetMs || !Number.isFinite(targetMs)) return ''
  const diffMs = targetMs - nowMs
  if (diffMs <= 60_000) return msg.quotaResetSoon
  return msg.quotaResetsIn(formatDurationSpan(diffMs))
}

/** What the user should know about the selected remote host, or null when its data is current. */
export function formatHostNotice(host: HostViewState, msg: UiMessages): string | null {
  if (host.status === 'local' || host.status === 'ok') return null
  const name = host.options.find((o) => o.id === host.selectedId)?.name ?? host.selectedId ?? ''
  if (host.status === 'connecting') return msg.hostConnecting(name)
  const reason =
    host.errorCode === 'not-installed'
      ? msg.hostNotInstalled(name)
      : host.errorCode === 'no-data'
        ? msg.hostNoData(name)
        : msg.hostUnreachable(name)
  if (host.fetchedAt === null) return reason
  return `${reason} · ${msg.hostStaleSince(new Date(host.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}`
}
