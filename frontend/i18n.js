// Bilingual i18n dictionary (Japanese & Chinese) and localized formatting helpers

const STORAGE_KEY = 'wbs_lang';

const WEEKDAYS = {
  ja: ['日', '月', '火', '水', '木', '金', '土'],
  zh: ['日', '一', '二', '三', '四', '五', '六'],
};

const DICT = {
  ja: {
    appTitle: 'WBS ガントカンバン',
    // Auth
    username: 'ユーザー名',
    password: 'パスワード',
    loginBtn: 'ログイン',
    logout: 'ログアウト',
    loggingIn: 'ログイン中...',
    // Header
    roleAdmin: '管理者',
    roleUser: 'メンバー',
    myColorTooltip: '自分の担当色を変更',
    changePassword: 'パスワード変更',
    adminSettings: '管理設定',
    themeToggle: 'テーマ切替',
    // Toolbar
    hideWeekends: '土日を隠す',
    hideHolidays: '祝日を隠す',
    today: '今日',
    zoomOut: '縮小',
    zoomIn: '拡大',
    historyLabel: '履歴',
    latestEditing: '最新',
    viewByDate: '日付で表示',
    backToLatest: '最新に戻る',
    pushMemoPlaceholder: 'メモ',
    pushBtn: 'Push',
    pushSuccess: 'スナップショット v{version} を保存しました',
    // Quick Add
    taskNamePlaceholder: 'タスク名',
    targetTemp: '臨時タスク',
    targetNewGroup: '新規の大タスク',
    targetChildOf: '「{name}」の小タスク',
    daysUnit: '日',
    workDaysLabel: '工数',
    typeLabel: '種別',
    addBtn: '追加',
    editBtn: '編集',
    deleteBtn: '削除',
    // Legend
    statusTodo: '未着手',
    statusInProgress: '進行中',
    statusDone: '完了',
    // Table & Gantt
    colTask: 'タスク',
    colOwner: '担当',
    colDays: '工数',
    emptyBoard: 'タスクがまだありません',
    newRowDropHint: '+',
    newLaneDropHint: '+',
    collapseAll: 'すべて折りたたむ',
    expandAll: 'すべて展開',
    collapseGroup: '折りたたむ',
    expandGroup: '展開',
    cycleStatusTooltip: 'クリックでステータス切替',
    filterTooltip: 'クリックで強調表示',
    // Kinds
    kindGroup: '大タスク',
    kindChild: '小タスク',
    kindTemp: '臨時タスク',
    // Task Detail Modal
    taskDetailTitle: 'タスク詳細',
    taskEditTitle: 'タスク編集',
    fieldParent: '親タスク',
    fieldName: 'タスク名',
    fieldType: 'タスク種別',
    fieldOwner: '担当者',
    fieldStatus: 'ステータス',
    fieldStartDate: '開始日',
    fieldDuration: '工数',
    fieldEndDate: '終了日',
    fieldNote: 'メモ',
    groupSummary: '{count}件 · {days}日',
    shiftChildrenLabel: '小タスクも同期移動',
    saveBtn: '保存',
    cancelBtn: 'キャンセル',
    closeBtn: '閉じる',
    confirmDeleteTask: 'タスク「{name}」を削除しますか？',
    confirmDeleteGroup: '大タスク「{name}」を削除しますか？\n含まれる {count} 件の小タスクも同時に削除されます。',
    taskCreated: 'タスクを追加しました',
    taskUpdated: 'タスクを更新しました',
    taskDeleted: 'タスクを削除しました',
    colorUpdated: '担当色を更新しました',
    // Password Modal
    changePasswordTitle: 'パスワード変更',
    currentPassword: '現在のパスワード',
    newPassword: '新しいパスワード',
    confirmPassword: '新しいパスワード（確認）',
    passwordMismatch: '新しいパスワードが一致しません',
    passwordTooShort: 'パスワードは4文字以上で入力してください',
    passwordUpdated: 'パスワードを変更しました',
    // Admin Modal
    adminModalTitle: '管理設定',
    tabUsers: 'ユーザー',
    tabTaskTypes: 'タスク種別',
    tabHolidays: '祝日 JSON',
    tabBackup: 'バックアップ',
    // Admin Users
    colUsername: 'ユーザー名',
    colDisplayName: '表示名',
    colRole: '権限',
    colColor: 'カラー',
    colResetPassword: '新パスワード',
    colActions: '操作',
    resetPasswordPlaceholder: '新パスワード',
    userCreated: 'ユーザーを追加しました',
    userUpdated: 'ユーザーを更新しました',
    userDeleted: 'ユーザーを削除しました',
    confirmDeleteUser: 'ユーザー「{name}」を削除しますか？',
    // Admin Task Types
    colNameJa: '日本語名',
    colNameZh: '中国語名',
    colSortOrder: '表示順',
    typeCreated: 'タスク種別を追加しました',
    typeUpdated: 'タスク種別を更新しました',
    typeDeleted: 'タスク種別を削除しました',
    confirmDeleteType: 'タスク種別「{name}」を削除しますか？',
    // Admin Holidays
    formatJsonBtn: 'JSON整形',
    holidaysValid: '{count}件',
    holidaysInvalidJson: 'JSON構文エラー: {msg}',
    holidaysInvalidFormat: 'YYYY-MM-DD 文字列の配列である必要があります',
    holidaysSaved: '祝日設定を保存しました',
    // Admin Backup
    downloadDbBtn: 'SQLite DB',
    downloadJsonBtn: 'JSON',
    runBackupNowBtn: '今すぐバックアップ',
    backupRunSuccess: 'バックアップを作成しました',
    rollingBackupsTitle: '自動バックアップ',
    noBackups: 'なし',
    colFilename: 'ファイル名',
    colBackupKind: '種類',
    colSize: 'サイズ',
    colCreatedAt: '作成日時',
    downloadBtn: '取得',
    restoreTitle: '復元',
    restoreDbBtn: 'DB 復元',
    restoreJsonBtn: 'JSON 復元',
    selectFileFirst: 'ファイルを選択してください',
    confirmRestoreDb: '選択した SQLite DB ファイルで現在のデータを完全に置き換えます。よろしいですか？',
    confirmRestoreJson: '選択した JSON ファイルで現在のデータと祝日設定を完全に置き換えます。よろしいですか？',
    restoreSuccess: 'データを復元しました。最新状態を再読み込みしました。',
    // Confirm Modal
    confirmTitle: '確認',
    confirmOk: '実行する',
    // Validation
    nameRequired: '名前を入力してください',
  },
  zh: {
    appTitle: 'WBS 甘特看板',
    // Auth
    username: '用户名',
    password: '密码',
    loginBtn: '登录',
    logout: '退出登录',
    loggingIn: '登录中...',
    // Header
    roleAdmin: '管理员',
    roleUser: '成员',
    myColorTooltip: '修改自己的负责人颜色',
    changePassword: '修改密码',
    adminSettings: '管理设置',
    themeToggle: '切换主题',
    // Toolbar
    hideWeekends: '隐藏周末',
    hideHolidays: '隐藏节假日',
    today: '今天',
    zoomOut: '缩小',
    zoomIn: '放大',
    historyLabel: '历史',
    latestEditing: '最新',
    viewByDate: '按日期查看',
    backToLatest: '返回最新',
    pushMemoPlaceholder: '备注',
    pushBtn: 'Push',
    pushSuccess: '已保存快照 v{version}',
    // Quick Add
    taskNamePlaceholder: '任务名',
    targetTemp: '临时任务',
    targetNewGroup: '新建大任务',
    targetChildOf: '「{name}」的小任务',
    daysUnit: '天',
    workDaysLabel: '工时',
    typeLabel: '类型',
    addBtn: '添加',
    editBtn: '编辑',
    deleteBtn: '删除',
    // Legend
    statusTodo: '待办',
    statusInProgress: '进行中',
    statusDone: '已完成',
    // Table & Gantt
    colTask: '任务',
    colOwner: '负责人',
    colDays: '工时',
    emptyBoard: '暂无任务',
    newRowDropHint: '+',
    newLaneDropHint: '+',
    collapseAll: '全部折叠',
    expandAll: '全部展开',
    collapseGroup: '折叠',
    expandGroup: '展开',
    cycleStatusTooltip: '点击切换状态',
    filterTooltip: '点击高亮筛选',
    // Kinds
    kindGroup: '大任务',
    kindChild: '小任务',
    kindTemp: '临时任务',
    // Task Detail Modal
    taskDetailTitle: '任务详情',
    taskEditTitle: '编辑任务',
    fieldParent: '所属大任务',
    fieldName: '任务名称',
    fieldType: '任务类型',
    fieldOwner: '负责人',
    fieldStatus: '状态',
    fieldStartDate: '开始日期',
    fieldDuration: '工时',
    fieldEndDate: '结束日期',
    fieldNote: '备注',
    groupSummary: '{count} 项 · {days} 天',
    shiftChildrenLabel: '同步平移小任务',
    saveBtn: '保存',
    cancelBtn: '取消',
    closeBtn: '关闭',
    confirmDeleteTask: '确定要删除任务「{name}」吗？',
    confirmDeleteGroup: '确定要删除大任务「{name}」吗？\n其包含的 {count} 个小任务也将一并删除。',
    taskCreated: '已添加任务',
    taskUpdated: '已更新任务',
    taskDeleted: '已删除任务',
    colorUpdated: '已更新负责人颜色',
    // Password Modal
    changePasswordTitle: '修改密码',
    currentPassword: '当前密码',
    newPassword: '新密码',
    confirmPassword: '确认新密码',
    passwordMismatch: '两次输入的新密码不一致',
    passwordTooShort: '密码长度至少为 4 个字符',
    passwordUpdated: '密码修改成功',
    // Admin Modal
    adminModalTitle: '管理设置',
    tabUsers: '用户',
    tabTaskTypes: '任务类型',
    tabHolidays: '节假日 JSON',
    tabBackup: '备份与恢复',
    // Admin Users
    colUsername: '用户名',
    colDisplayName: '显示名称',
    colRole: '角色',
    colColor: '颜色',
    colResetPassword: '重置密码',
    colActions: '操作',
    resetPasswordPlaceholder: '新密码',
    userCreated: '已新增用户',
    userUpdated: '已更新用户',
    userDeleted: '已删除用户',
    confirmDeleteUser: '确定要删除用户「{name}」吗？',
    // Admin Task Types
    colNameJa: '日文名',
    colNameZh: '中文名',
    colSortOrder: '排序',
    typeCreated: '已新增任务类型',
    typeUpdated: '已更新任务类型',
    typeDeleted: '已删除任务类型',
    confirmDeleteType: '确定要删除任务类型「{name}」吗？',
    // Admin Holidays
    formatJsonBtn: '格式化 JSON',
    holidaysValid: '{count} 项',
    holidaysInvalidJson: 'JSON 语法错误：{msg}',
    holidaysInvalidFormat: '必须是 YYYY-MM-DD 格式的字符串数组',
    holidaysSaved: '节假日配置已保存',
    // Admin Backup
    downloadDbBtn: 'SQLite DB',
    downloadJsonBtn: 'JSON',
    runBackupNowBtn: '立即备份',
    backupRunSuccess: '已创建备份文件',
    rollingBackupsTitle: '自动备份',
    noBackups: '暂无',
    colFilename: '文件名',
    colBackupKind: '类型',
    colSize: '大小',
    colCreatedAt: '创建时间',
    downloadBtn: '下载',
    restoreTitle: '恢复',
    restoreDbBtn: '恢复 DB',
    restoreJsonBtn: '恢复 JSON',
    selectFileFirst: '请先选择要上传的备份文件',
    confirmRestoreDb: '确定使用所选 SQLite DB 文件覆盖当前所有数据吗？',
    confirmRestoreJson: '确定使用所选 JSON 文件覆盖当前所有数据和节假日配置吗？',
    restoreSuccess: '数据恢复成功，已重新加载最新看板。',
    // Confirm Modal
    confirmTitle: '确认操作',
    confirmOk: '确认',
    // Validation
    nameRequired: '请输入名称',
  },
};

const ERROR_MESSAGES = {
  ja: {
    AUTH_REQUIRED: 'ログインが必要です',
    INVALID_CREDENTIALS: 'ユーザー名またはパスワードが正しくありません',
    FORBIDDEN: 'この操作を行う権限がありません',
    TASK_OVERLAP: '同じ行・レーン内でタスク期間が重複しています',
    OUTSIDE_PARENT: '小タスクは大タスクの期間内に収まる必要があります',
    PARENT_IMMUTABLE: 'タスクの所属（大タスク・小タスク・臨時タスク）は変更できません',
    INVALID_DATE: '日付の形式が正しくありません（YYYY-MM-DD）',
    NON_WORKING_DAY: '開始日には営業日（土日・祝日以外）を指定してください',
    INVALID_DURATION: '工数は1以上の整数を指定してください',
    NOT_FOUND: '対象のデータが見つかりません',
    USER_EXISTS: 'このユーザー名は既に使用されています',
    CANNOT_DELETE_SELF: '現在ログイン中の自分自身は削除できません',
    LAST_ADMIN: '最後の管理者の権限変更や削除はできません',
    USER_HAS_TASKS: '担当タスクが残っているユーザーは削除できません',
    TYPE_IN_USE: 'タスクで使用中の種別は削除できません',
    INVALID_HOLIDAYS: '祝日データの形式が正しくありません（YYYY-MM-DD配列）',
    SNAPSHOT_NOT_FOUND_FOR_DATE: '指定日以前のスナップショットは見つかりませんでした',
    INVALID_BACKUP: 'バックアップファイルが不正または破損しています',
    INVALID_INPUT: '入力値が正しくありません',
    NETWORK_ERROR: 'サーバーと通信できませんでした',
    UNKNOWN_ERROR: 'エラーが発生しました',
  },
  zh: {
    AUTH_REQUIRED: '请先登录',
    INVALID_CREDENTIALS: '用户名或密码错误',
    FORBIDDEN: '您没有权限执行此操作',
    TASK_OVERLAP: '同一行或同一泳道内存在时间重叠的任务',
    OUTSIDE_PARENT: '小任务的时间范围必须完全在大任务范围内',
    PARENT_IMMUTABLE: '不可更改任务的层级归属（大任务/小任务/临时任务）',
    INVALID_DATE: '日期格式无效（应为 YYYY-MM-DD）',
    NON_WORKING_DAY: '开始日期必须是工作日（非周末且非节假日）',
    INVALID_DURATION: '工时必须为大于等于 1 的整数',
    NOT_FOUND: '未找到目标数据',
    USER_EXISTS: '该用户名已存在',
    CANNOT_DELETE_SELF: '不能删除当前正在登录的账号',
    LAST_ADMIN: '无法取消或删除最后一个管理员账号',
    USER_HAS_TASKS: '该用户仍有负责的任务，无法删除',
    TYPE_IN_USE: '该任务类型仍被任务引用，无法删除',
    INVALID_HOLIDAYS: '节假日格式无效（应为 YYYY-MM-DD 字符串数组）',
    SNAPSHOT_NOT_FOUND_FOR_DATE: '未找到该日期及之前的历史快照',
    INVALID_BACKUP: '备份文件格式无效或已损坏',
    INVALID_INPUT: '输入参数无效，请检查后重试',
    NETWORK_ERROR: '无法连接到服务器',
    UNKNOWN_ERROR: '操作失败，请重试',
  },
};

let currentLang = 'ja';
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'ja' || saved === 'zh') {
    currentLang = saved;
  }
} catch {
  // ignore storage errors
}

export function getLang() {
  return currentLang;
}

export function setLang(lang) {
  if (lang !== 'ja' && lang !== 'zh') return;
  currentLang = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // ignore
  }
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ja';
}

export function t(key, params = null) {
  const dict = DICT[currentLang] || DICT.ja;
  let str = dict[key] ?? DICT.ja[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      str = str.replaceAll(`{${k}}`, String(v ?? ''));
    }
  }
  return str;
}

export function translateError(err) {
  const map = ERROR_MESSAGES[currentLang] || ERROR_MESSAGES.ja;
  if (!err) return map.UNKNOWN_ERROR;
  if (typeof err === 'string') {
    return map[err] || err;
  }
  const code = err.error_code;
  if (code && map[code]) {
    return map[code];
  }
  if (err.detail && typeof err.detail === 'string') {
    return err.detail;
  }
  return map.UNKNOWN_ERROR;
}

export function getWeekdays() {
  return WEEKDAYS[currentLang] || WEEKDAYS.ja;
}

export function formatMonthHeader(year, month) {
  if (currentLang === 'zh') {
    return `${year}年${month}月`;
  }
  return `${year}年${month}月`;
}

export function getTypeName(typeObj) {
  if (!typeObj) return '';
  return currentLang === 'zh' ? (typeObj.name_zh || typeObj.name_ja) : (typeObj.name_ja || typeObj.name_zh);
}

export function getStatusInfo(status) {
  switch (status) {
    case 'done':
      return { icon: '✓', label: t('statusDone'), key: 'done' };
    case 'in_progress':
      return { icon: '◐', label: t('statusInProgress'), key: 'in_progress' };
    case 'todo':
    default:
      return { icon: '○', label: t('statusTodo'), key: 'todo' };
  }
}

export function getKindLabel(kind, parentId) {
  if (kind === 'group') return t('kindGroup');
  if (parentId) return t('kindChild');
  return t('kindTemp');
}

export function formatDays(n) {
  return `${n}${t('daysUnit')}`;
}
