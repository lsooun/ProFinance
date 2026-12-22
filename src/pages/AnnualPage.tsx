import { useEffect, useState } from 'react';
import { Badge, Button, Card, EmptyState, Input, Modal, Textarea } from '@/components/ui';
import { formatCurrency, formatCurrencyDetailed, formatDate, formatHours } from '@/lib/format';
import { useAuth } from '@/context/auth-context';
import {
  getAnnualOverview, getAnnualPeriods, getAnnualProjects, saveAnnualPlan, saveAnnualTargets, setAnnualClosed,
} from '@/lib/storage';
import type { AnnualOverview, AnnualPeriod, AnnualProjectRow } from '@/types';
import { CalendarRange, Lock, Pencil, RefreshCw, Unlock, AlertCircle } from 'lucide-react';

interface PlanForm {
  planned_contract: string;
  planned_revenue: string;
  budget_labor: string;
  budget_travel: string;
  budget_other: string;
  remark: string;
}

const EMPTY_PLAN: PlanForm = {
  planned_contract: '0', planned_revenue: '0', budget_labor: '0', budget_travel: '0', budget_other: '0', remark: '',
};

const PLAN_FIELDS: Array<{ key: keyof Omit<PlanForm, 'remark'>; label: string }> = [
  { key: 'planned_contract', label: '年度合同计划（含税）' },
  { key: 'planned_revenue', label: '年度收入计划（不含税）' },
  { key: 'budget_labor', label: '年度人力预算' },
  { key: 'budget_travel', label: '年度差旅预算' },
  { key: 'budget_other', label: '年度其他预算' },
];

function periodLabel(period: AnnualPeriod) {
  return period.status === 'closed' ? '已关账' : '进行中';
}

function targetRate(actual: number, target: number) {
  if (target <= 0) return '—';
  return `${Math.round((actual / target) * 100)}%`;
}

function signedCurrencyDetailed(value: number) {
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${formatCurrencyDetailed(Math.abs(value))}`;
}

function signedCurrency(value: number) {
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${formatCurrency(Math.abs(value))}`;
}

function signedPercent(value: number | null) {
  if (value === null) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;
}

export default function AnnualPage() {
  const { profile } = useAuth();
  const isAdmin = profile?.role === 'admin';
  const currentYear = new Date().getFullYear();
  const [periods, setPeriods] = useState<AnnualPeriod[]>([]);
  const [year, setYear] = useState(currentYear);
  const [overview, setOverview] = useState<AnnualOverview | null>(null);
  const [projects, setProjects] = useState<AnnualProjectRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [planProject, setPlanProject] = useState<AnnualProjectRow | null>(null);
  const [planForm, setPlanForm] = useState<PlanForm>(EMPTY_PLAN);
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [targetForm, setTargetForm] = useState({ target_contract: '0', target_revenue: '0', target_profit: '0', target_cash: '0', remark: '' });
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    let active = true;
    getAnnualPeriods()
      .then((result) => {
        if (!active) return;
        const years = result.years.length ? result.years : [];
        setPeriods(years);
        setYear((current) => (years.some((period) => period.year === current) ? current : years[0]?.year ?? current));
      })
      .catch(() => { if (active) setError('年度列表加载失败，请稍后重试。'); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    Promise.all([getAnnualOverview(year), getAnnualProjects(year)])
      .then(([overviewResult, projectResult]) => {
        if (!active) return;
        setOverview(overviewResult);
        setProjects(projectResult.items);
      })
      .catch(() => { if (active) setError('年度数据加载失败，请稍后重试。'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [year, refreshKey]);

  const period = overview?.period;
  const annual = overview?.summary.annual;
  const cumulative = overview?.summary.cumulative;
  const counts = overview?.summary.counts;
  const deviations = overview?.summary.deviations;
  const closed = period?.status === 'closed';
  const hasDeviation = Boolean(deviations && (
    Math.abs(deviations.contract.delta) > 0.004 || Math.abs(deviations.budget.delta) > 0.004
  ));

  function refresh() {
    setRefreshKey((key) => key + 1);
  }

  function openPlan(project: AnnualProjectRow) {
    const plan = project.plan;
    setPlanProject(project);
    setPlanForm(plan ? {
      planned_contract: String(plan.planned_contract), planned_revenue: String(plan.planned_revenue),
      budget_labor: String(plan.budget_labor), budget_travel: String(plan.budget_travel),
      budget_other: String(plan.budget_other), remark: plan.remark || '',
    } : { ...EMPTY_PLAN });
    setModalError(null);
  }

  async function handleSavePlan() {
    if (!planProject) return;
    setSaving(true);
    setModalError(null);
    try {
      await saveAnnualPlan(year, planProject.id, {
        planned_contract: Number(planForm.planned_contract) || 0,
        planned_revenue: Number(planForm.planned_revenue) || 0,
        budget_labor: Number(planForm.budget_labor) || 0,
        budget_travel: Number(planForm.budget_travel) || 0,
        budget_other: Number(planForm.budget_other) || 0,
        remark: planForm.remark,
      });
      setPlanProject(null);
      refresh();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : '保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  function openTargets() {
    if (!period) return;
    setTargetForm({
      target_contract: String(period.target_contract || 0), target_revenue: String(period.target_revenue || 0),
      target_profit: String(period.target_profit || 0), target_cash: String(period.target_cash || 0),
      remark: period.remark || '',
    });
    setModalError(null);
    setTargetsOpen(true);
  }

  async function handleSaveTargets() {
    setSaving(true);
    setModalError(null);
    try {
      await saveAnnualTargets(year, {
        target_contract: Number(targetForm.target_contract) || 0,
        target_revenue: Number(targetForm.target_revenue) || 0,
        target_profit: Number(targetForm.target_profit) || 0,
        target_cash: Number(targetForm.target_cash) || 0,
        remark: targetForm.remark,
      });
      setTargetsOpen(false);
      refresh();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : '保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleClose() {
    if (!period || !isAdmin) return;
    const closingYear = !closed;
    if (!window.confirm(closingYear
      ? `确定关账 ${year} 年吗？关账后将禁止新增、修改、删除该年度收支、工时、回款节点和年度计划。`
      : `确定反关账 ${year} 年吗？`)) return;
    setClosing(true);
    try {
      await setAnnualClosed(year, closingYear);
      refresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : '操作失败，请稍后重试。');
    } finally {
      setClosing(false);
    }
  }

  if (error) {
    return <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>;
  }

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <CalendarRange className="w-5 h-5 text-slate-400" />
            <h2 className="text-xl font-semibold text-slate-900">年度管理</h2>
          </div>
          <p className="mt-1 text-sm text-slate-500">年度经营目标、项目年度计划与年度汇总；累计数据始终保留。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="h-10 cursor-pointer rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 focus:outline-none"
            aria-label="选择年度"
          >
            {periods.map((item) => <option key={item.year} value={item.year}>{item.year} 年</option>)}
            {!periods.some((item) => item.year === year) && <option value={year}>{year} 年</option>}
          </select>
          {period && <Badge className={period.status === 'closed' ? 'bg-slate-100 text-slate-600 border-slate-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}>{periodLabel(period)}</Badge>}
          <Button variant="outline" onClick={refresh}><RefreshCw className="w-4 h-4" /> 刷新</Button>
          {isAdmin && (
            <Button variant="outline" onClick={openTargets} disabled={closed}><Pencil className="w-4 h-4" /> 编辑年度目标</Button>
          )}
          {isAdmin && (
            <Button variant={closed ? 'outline' : 'danger'} onClick={() => void handleToggleClose()} disabled={closing}>
              {closed ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
              {closing ? '处理中…' : closed ? '反关账' : '年度关账'}
            </Button>
          )}
        </div>
      </div>

      {loading || !overview || !annual || !cumulative || !counts ? (
        <Card><div className="p-12 text-center text-sm text-slate-500">正在加载年度数据…</div></Card>
      ) : (
        <>
          {closed && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              <Lock className="w-4 h-4 mt-0.5" />
              <span>该年度已关账。收支、工时、回款节点、签约日期和年度计划已禁止修改；管理员可反关账后继续编辑。</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Card className="p-5">
              <p className="text-sm text-slate-500">回款</p>
              <p className="mt-1 text-xl font-bold text-emerald-700">{formatCurrencyDetailed(annual.cashIncome)}</p>
              <p className="mt-1 text-xs text-slate-400">累计 {formatCurrencyDetailed(cumulative.cashIncome)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">付款</p>
              <p className="mt-1 text-xl font-bold text-rose-600">{formatCurrencyDetailed(annual.cashExpense)}</p>
              <p className="mt-1 text-xs text-slate-400">累计 {formatCurrencyDetailed(cumulative.cashExpense)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">现金净额</p>
              <p className={`mt-1 text-xl font-bold ${annual.cashNet >= 0 ? 'text-slate-900' : 'text-rose-600'}`}>{formatCurrencyDetailed(annual.cashNet)}</p>
              <p className="mt-1 text-xs text-slate-400">累计 {formatCurrencyDetailed(cumulative.cashNet)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">新签合同</p>
              <p className="mt-1 text-xl font-bold text-slate-900">{formatCurrency(annual.contractNew)}</p>
              <p className="mt-1 text-xs text-slate-400">累计 {formatCurrency(cumulative.contractTotal)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">年度计划收入</p>
              <p className="mt-1 text-xl font-bold text-slate-900">{formatCurrency(annual.revenuePlan)}</p>
              <p className="mt-1 text-xs text-slate-400">年度合同计划 {formatCurrency(annual.contractPlan)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">年度预算</p>
              <p className="mt-1 text-xl font-bold text-slate-900">{formatCurrency(annual.budgetPlan)}</p>
              <p className="mt-1 text-xs text-slate-400">累计项目预算 {formatCurrency(cumulative.budgetTotal)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">年度计划利润</p>
              <p className={`mt-1 text-xl font-bold ${annual.plannedProfit >= 0 ? 'text-slate-900' : 'text-rose-600'}`}>{formatCurrency(annual.plannedProfit)}</p>
              <p className="mt-1 text-xs text-slate-400">累计计划利润 {formatCurrency(cumulative.plannedProfit)}</p>
            </Card>
            <Card className="p-5">
              <p className="text-sm text-slate-500">工时</p>
              <p className="mt-1 text-xl font-bold text-slate-900">{formatHours(annual.hours)}</p>
              <p className="mt-1 text-xs text-slate-400">累计 {formatHours(cumulative.hours)}</p>
            </Card>
          </div>

          <Card className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">年度目标完成情况</h3>
                <p className="mt-1 text-xs text-slate-500">目标由管理员维护；实际口径：新签合同按签约日期，回款按交易日期，收入/利润按项目年度计划。</p>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
              {[
                { label: '合同目标', target: period?.target_contract || 0, actual: annual.contractNew, hint: '本年新签合同' },
                { label: '回款目标', target: period?.target_cash || 0, actual: annual.cashIncome, hint: '本年回款' },
                { label: '收入目标', target: period?.target_revenue || 0, actual: annual.revenuePlan, hint: '年度计划收入' },
                { label: '利润目标', target: period?.target_profit || 0, actual: annual.plannedProfit, hint: '年度计划利润' },
              ].map((item) => (
                <div key={item.label} className="rounded-lg border border-slate-200 p-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-medium text-slate-500">{item.label}</p>
                    <span className="text-xs font-semibold text-slate-700">{targetRate(item.actual, item.target)}</span>
                  </div>
                  <p className="mt-2 text-sm text-slate-500">{item.hint}</p>
                  <p className="mt-1 text-lg font-bold text-slate-900">{formatCurrency(item.actual)}</p>
                  <p className="mt-1 text-xs text-slate-400">目标 {formatCurrency(item.target)}</p>
                </div>
              ))}
            </div>
            {period?.remark && <p className="mt-3 text-xs text-slate-500">年度备注：{period.remark}</p>}
          </Card>

          {hasDeviation && deviations && (
            <Card className="border-amber-200 bg-amber-50/50 p-5">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div>
                  <h3 className="text-base font-semibold text-slate-900">年度计划合计与项目总合同 / 总预算存在偏差</h3>
                  <p className="mt-1 text-xs text-slate-500">
                    年度计划按自然年编制，项目总合同 / 总预算为项目全周期累计；跨年度安排、合同或预算调整都会产生差额，请核对。
                  </p>
                </div>
              </div>
              <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                {[
                  { key: 'contract' as const, label: '合同', planLabel: '年度合同计划合计', totalLabel: '项目总合同' },
                  { key: 'budget' as const, label: '预算', planLabel: '年度预算合计', totalLabel: '项目总预算' },
                ].map((item) => {
                  const deviation = deviations[item.key];
                  const differs = Math.abs(deviation.delta) > 0.004;
                  return (
                    <div key={item.key} className="rounded-lg border border-amber-200 bg-white p-4">
                      <div className="flex items-center justify-between">
                        <h4 className="text-sm font-semibold text-slate-900">{item.label}</h4>
                        <span className={`text-xs font-medium ${differs ? 'text-amber-700' : 'text-emerald-600'}`}>
                          {differs ? '存在偏差' : '一致'}
                        </span>
                      </div>
                      <dl className="mt-3 space-y-2 text-sm">
                        <div className="flex items-center justify-between gap-3">
                          <dt className="text-slate-500">{item.planLabel}</dt>
                          <dd className="font-medium text-slate-900">{formatCurrencyDetailed(deviation.planTotal)}</dd>
                        </div>
                        <div className="flex items-center justify-between gap-3">
                          <dt className="text-slate-500">{item.totalLabel}</dt>
                          <dd className="font-medium text-slate-900">{formatCurrencyDetailed(deviation.projectTotal)}</dd>
                        </div>
                        <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-2">
                          <dt className="text-slate-500">差额</dt>
                          <dd className="text-right">
                            <span className={`font-semibold ${differs ? 'text-amber-700' : 'text-emerald-600'}`}>
                              {signedCurrencyDetailed(deviation.delta)}
                            </span>
                            <span className="ml-1 text-xs text-slate-400">({signedPercent(deviation.deltaPercent)})</span>
                          </dd>
                        </div>
                      </dl>
                      <p className="mt-2 text-xs text-slate-500">
                        {deviation.mismatchProjectCount > 0
                          ? `${deviation.mismatchProjectCount} 个项目的年度计划与${item.totalLabel}不一致`
                          : '无单个项目偏差'}
                      </p>
                    </div>
                  );
                })}
              </div>
              {counts.unplannedProjectCount > 0 && (
                <p className="mt-3 text-xs text-amber-800">
                  未编制年度计划的 {counts.unplannedProjectCount} 个项目按年度计划 0 计入，也会形成上述差额。
                </p>
              )}
            </Card>
          )}

          {(counts.unplannedProjectCount > 0 || counts.missingSignDateCount > 0) && (
            <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              <span className="flex items-center gap-1"><AlertCircle className="w-4 h-4" /> 未编制年度计划：{counts.unplannedProjectCount} 个项目</span>
              <span className="flex items-center gap-1"><AlertCircle className="w-4 h-4" /> 未填写签约日期：{counts.missingSignDateCount} 个项目</span>
            </div>
          )}

          <Card className="p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-slate-900">月度趋势 — {year} 年</h3>
                <p className="mt-1 text-xs text-slate-500">收入/支出为实际收付，工时为实际填报，新签合同按签约日期。</p>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-left text-xs text-slate-500">
                    <th className="pb-2 font-medium">月份</th>
                    <th className="pb-2 text-right font-medium">回款</th>
                    <th className="pb-2 text-right font-medium">付款</th>
                    <th className="pb-2 text-right font-medium">现金净额</th>
                    <th className="pb-2 text-right font-medium">工时</th>
                    <th className="pb-2 text-right font-medium">新签合同</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {overview.monthly.map((month) => (
                    <tr key={month.month} className="hover:bg-slate-50">
                      <td className="py-2 text-slate-600">{month.month} 月</td>
                      <td className="py-2 text-right text-emerald-600">{formatCurrency(month.income)}</td>
                      <td className="py-2 text-right text-rose-600">{formatCurrency(month.expense)}</td>
                      <td className={`py-2 text-right font-medium ${month.net >= 0 ? 'text-slate-900' : 'text-rose-600'}`}>{formatCurrency(month.net)}</td>
                      <td className="py-2 text-right text-slate-600">{formatHours(month.hours)}</td>
                      <td className="py-2 text-right text-slate-900">{formatCurrency(month.newContracts)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-slate-900">项目年度计划与执行</h3>
                <p className="mt-1 text-xs text-slate-500">未编制年度计划的项目仍会显示，点击“编制年度计划”补全。</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge className="bg-slate-100 text-slate-600 border-slate-200">{counts.projectCount} 个项目 · {counts.plannedProjectCount} 个已编制</Badge>
                {deviations && (deviations.contract.mismatchProjectCount > 0 || deviations.budget.mismatchProjectCount > 0) && (
                  <Badge className="bg-amber-50 text-amber-700 border-amber-200">
                    计划偏差：合同 {deviations.contract.mismatchProjectCount} · 预算 {deviations.budget.mismatchProjectCount}
                  </Badge>
                )}
              </div>
            </div>
            {projects.length === 0 ? (
              <EmptyState icon={<CalendarRange className="w-6 h-6" />} title="暂无项目" description="当前年度没有可管理的项目。" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1050px] text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 text-left text-xs text-slate-500">
                      <th className="pb-2 font-medium">项目</th>
                      <th className="pb-2 font-medium">负责人 / 签约日期</th>
                      <th className="pb-2 text-right font-medium">年度合同计划</th>
                      <th className="pb-2 text-right font-medium">年度收入计划</th>
                      <th className="pb-2 text-right font-medium">年度预算</th>
                      <th className="pb-2 text-right font-medium">本年回款 / 付款</th>
                      <th className="pb-2 text-right font-medium">本年工时</th>
                      <th className="pb-2 text-right font-medium">年度计划利润</th>
                      <th className="pb-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {projects.map((project) => {
                      const planBudget = project.plan ? project.plan.budget_labor + project.plan.budget_travel + project.plan.budget_other : 0;
                      return (
                        <tr key={project.id} className="hover:bg-slate-50">
                          <td className="py-2.5 pr-3 font-medium text-slate-900">{project.name}</td>
                          <td className="py-2.5 pr-3 text-xs text-slate-500">
                            <p>{project.manager_name || '未指定'} {project.co_managers.length > 0 ? `· 协作 ${project.co_managers.length} 人` : ''}</p>
                            <p className={!project.contract_sign_date ? 'text-amber-600' : ''}>{project.contract_sign_date ? `签约 ${formatDate(project.contract_sign_date)}` : '未填写签约日期'}</p>
                          </td>
                          <td className="py-2.5 text-right text-slate-700">
                            {project.hasPlan ? (
                              <div>
                                <div>{formatCurrency(project.plan!.planned_contract)}</div>
                                {project.contractDeviation !== null && Math.abs(project.contractDeviation) > 0.004 && (
                                  <div className="mt-0.5 text-[11px] text-amber-600">
                                    较总合同 {signedCurrency(project.contractDeviation)}
                                  </div>
                                )}
                              </div>
                            ) : '未编制'}
                          </td>
                          <td className="py-2.5 text-right text-slate-700">{project.hasPlan ? formatCurrency(project.plan!.planned_revenue) : '—'}</td>
                          <td className="py-2.5 text-right text-slate-700">
                            {project.hasPlan ? (
                              <div>
                                <div>{formatCurrency(planBudget)}</div>
                                {project.budgetDeviation !== null && Math.abs(project.budgetDeviation) > 0.004 && (
                                  <div className="mt-0.5 text-[11px] text-amber-600">
                                    较总预算 {signedCurrency(project.budgetDeviation)}
                                  </div>
                                )}
                              </div>
                            ) : '—'}
                          </td>
                          <td className="py-2.5 text-right text-xs whitespace-nowrap">
                            <p className="text-emerald-600">{formatCurrency(project.annualIncome)}</p>
                            <p className="text-rose-600">{formatCurrency(project.annualExpense)}</p>
                          </td>
                          <td className="py-2.5 text-right text-slate-600">{formatHours(project.annualHours)}</td>
                          <td className={`py-2.5 text-right font-medium ${project.plannedProfit === null ? 'text-slate-400' : project.plannedProfit >= 0 ? 'text-slate-900' : 'text-rose-600'}`}>{project.plannedProfit === null ? '—' : formatCurrency(project.plannedProfit)}</td>
                          <td className="py-2.5 text-right">
                            <Button variant="outline" size="sm" disabled={closed} onClick={() => openPlan(project)}>
                              <Pencil className="w-3.5 h-3.5" /> {project.hasPlan ? '编辑计划' : '编制年度计划'}
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <Modal open={!!planProject} onClose={() => setPlanProject(null)} title={`${year} 年项目年度计划`} size="md">
        {planProject && (
          <div className="space-y-4">
            <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
              项目：<span className="font-medium text-slate-900">{planProject.name}</span>
              <span className="ml-2 text-xs text-slate-400">项目总合同 {formatCurrency(planProject.revenue)} · 项目总预算 {formatCurrency(planProject.budget)}</span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {PLAN_FIELDS.map((field) => (
                <Input key={field.key} label={field.label} type="number" min="0" step="0.01"
                  value={planForm[field.key]}
                  onChange={(e) => setPlanForm((form) => ({ ...form, [field.key]: e.target.value }))} />
              ))}
            </div>
            <Textarea label="计划备注" rows={2} value={planForm.remark} onChange={(e) => setPlanForm((form) => ({ ...form, remark: e.target.value }))} />
            <p className="text-xs text-slate-400">年度计划利润 = 年度收入计划 − 年度人力/差旅/其他预算。这里的年度计划不会自动回写项目总预算。</p>
            {modalError && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{modalError}</p>}
            <div className="flex justify-end gap-3">
              <Button variant="outline" onClick={() => setPlanProject(null)} disabled={saving}>取消</Button>
              <Button onClick={() => void handleSavePlan()} disabled={saving}>{saving ? '保存中…' : '保存年度计划'}</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={targetsOpen} onClose={() => setTargetsOpen(false)} title="编辑年度目标" size="md">
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {[
              { key: 'target_contract', label: '年度合同目标' },
              { key: 'target_cash', label: '年度回款目标' },
              { key: 'target_revenue', label: '年度收入目标' },
              { key: 'target_profit', label: '年度利润目标' },
            ].map((field) => (
              <Input key={field.key} label={field.label} type="number" min="0" step="0.01"
                value={targetForm[field.key as keyof typeof targetForm]}
                onChange={(e) => setTargetForm((form) => ({ ...form, [field.key]: e.target.value }))} />
            ))}
          </div>
          <Textarea label="年度备注" rows={2} value={targetForm.remark} onChange={(e) => setTargetForm((form) => ({ ...form, remark: e.target.value }))} />
          {modalError && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{modalError}</p>}
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setTargetsOpen(false)} disabled={saving}>取消</Button>
            <Button onClick={() => void handleSaveTargets()} disabled={saving}>{saving ? '保存中…' : '保存年度目标'}</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
