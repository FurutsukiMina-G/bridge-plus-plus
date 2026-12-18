import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBudgetChip,
  formatBudgetMenuSummary,
  formatPreflightLine,
  formatBudgetExhaustedBanner,
  formatCreditReason,
  formatRateAlert,
  isLowBalanceConfirmation,
  formatLowBalanceDialog,
  formatTurnEstimatedCredits,
  formatTurnCreditsSegment,
  formatEfficiencyLine,
  formatTopBalanceMeta,
  parseBudgetInput,
  effErrorMessage
} from '../app/ui/eff-view.js';
import {stopLabel,stopNote} from '../app/ui/upstream.js';
import {startupPageHtml,activeStartupPreset,startupPatchFromPath,economyNumberPatch} from '../app/ui/startup.js';
import {DEFAULT_STARTUP_PREFERENCES,mergeStartupPreferences} from '../app/services/startup-preferences.mjs';
import {SessionMetrics} from '../app/ui/metrics.js';

test('C1 budget chip: new session states, required border, draft override and unsupported hiding',()=>{
  assert.equal(formatBudgetChip({mode:'new',preflightBudget:null}).visible,false);
  assert.equal(formatBudgetChip({mode:'new',preflightBudget:{supported:false,required:false,defaultCredits:null}}).visible,false);

  const reqDefault=formatBudgetChip({mode:'new',preflightBudget:{supported:true,required:true,defaultCredits:300}});
  assert.equal(reqDefault.visible,true);
  assert.equal(reqDefault.text,'预算 300');
  assert.equal(reqDefault.accentBorder,true);
  assert.equal(reqDefault.required,true);
  assert.equal(reqDefault.limitCredits,300);

  const reqDraftNull=formatBudgetChip({mode:'new',preflightBudget:{supported:true,required:true,defaultCredits:300},draftBudget:null});
  assert.equal(reqDraftNull.text,'预算 300');
  assert.equal(reqDraftNull.limitCredits,300);

  const optDefault=formatBudgetChip({mode:'new',preflightBudget:{supported:true,required:false,defaultCredits:300}});
  assert.equal(optDefault.visible,true);
  assert.equal(optDefault.text,'预算 不限');
  assert.equal(optDefault.accentBorder,false);
  assert.equal(optDefault.limitCredits,null);

  const optDraft=formatBudgetChip({mode:'new',preflightBudget:{supported:true,required:false,defaultCredits:300},draftBudget:150.5});
  assert.equal(optDraft.text,'预算 150.5');
  assert.equal(optDraft.limitCredits,150.5);
});

test('C1 budget chip: existing session states, color tiers, segment math and unknown coverage tooltip',()=>{
  assert.equal(formatBudgetChip({mode:'session',budget:null}).visible,false);
  assert.equal(formatBudgetChip({mode:'session',budget:{state:'unsupported'}}).visible,false);

  const unset=formatBudgetChip({mode:'session',budget:{state:'unset'}});
  assert.equal(unset.visible,true);
  assert.equal(unset.text,'预算 不限');
  assert.equal(unset.tone,'normal');
  assert.equal(unset.progress,null);

  const normal=formatBudgetChip({
    mode:'session',
    budget:{state:'active',limitCredits:300,grantedCredits:300,spentCredits:123,remainingCredits:177,coverage:{pricedRequests:4,unknownRequests:0}}
  });
  assert.equal(normal.text,'已用 123 / 300');
  assert.equal(normal.tone,'normal');
  assert.ok(Math.abs(normal.progress-123/300)<1e-9);
  assert.equal(normal.title,'本段额度 300 积分 · 已用 123（估算） · 剩余 177');

  const amber=formatBudgetChip({
    mode:'session',
    budget:{state:'active',limitCredits:300,grantedCredits:300,spentCredits:240,remainingCredits:60,coverage:{pricedRequests:8,unknownRequests:2}}
  });
  assert.equal(amber.text,'已用 240 / 300');
  assert.equal(amber.tone,'amber');
  assert.equal(amber.progress,0.8);
  assert.match(amber.title,/本段额度 300 积分 · 已用 240（估算） · 剩余 60/);
  assert.match(amber.title,/有 2 个请求无法计价，实际可能更多/);

  const redAt100=formatBudgetChip({
    mode:'session',
    budget:{state:'active',limitCredits:300,grantedCredits:300,spentCredits:300,remainingCredits:0}
  });
  assert.equal(redAt100.tone,'red');
  assert.equal(redAt100.progress,1);

  const continuedSegment=formatBudgetChip({
    mode:'session',
    budget:{state:'active',limitCredits:300,grantedCredits:605,spentCredits:428,remainingCredits:177}
  });
  assert.equal(continuedSegment.text,'已用 123 / 300');
  assert.equal(continuedSegment.tone,'normal');
  assert.equal(continuedSegment.title,'本段额度 300 积分 · 已用 123（估算） · 剩余 177');

  const exhausted=formatBudgetChip({
    mode:'session',
    budget:{state:'exhausted',limitCredits:300,grantedCredits:300,spentCredits:308,remainingCredits:0}
  });
  assert.equal(exhausted.text,'预算已用完');
  assert.equal(exhausted.tone,'red');
  assert.equal(exhausted.progress,1);
});

test('C1 budget input parser enforces min 1 and at most 2 decimals',()=>{
  assert.deepEqual(parseBudgetInput('300'),{ok:true,value:300,error:null});
  assert.deepEqual(parseBudgetInput('1.25'),{ok:true,value:1.25,error:null});
  assert.equal(parseBudgetInput('0.5').ok,false);
  assert.equal(parseBudgetInput('10.123').ok,false);
  assert.equal(parseBudgetInput('-50').ok,false);
  assert.equal(parseBudgetInput('').ok,false);
});

test('C2 preflight estimate and balance copy across exact, tier, no_data and balance states',()=>{
  assert.equal(
    formatPreflightLine({
      needsModelSelection:false,
      estimate:{status:'ok',basis:'exact',samples:8,lowCredits:12,highCredits:30},
      balance:{source:'workbuddy',amount:1680,state:'fresh'}
    }),
    '预计每轮 12–30 积分（同模型同环境 8 轮） · WorkBuddy 余额 1,680'
  );

  assert.equal(
    formatPreflightLine({
      needsModelSelection:false,
      estimate:{status:'ok',basis:'tier',samples:8,lowCredits:12,highCredits:30},
      balance:{source:'qoder',amount:980,state:'fresh'}
    }),
    '预计每轮 12–30 积分（同价位 8 轮） · Qoder 余额 980'
  );

  assert.equal(
    formatPreflightLine({
      needsModelSelection:false,
      estimate:{status:'no_data',basis:'none',samples:0,lowCredits:null,highCredits:null},
      balance:{source:'workbuddy',amount:1680,state:'fresh'}
    }),
    '暂无历史可预估 · WorkBuddy 余额 1,680'
  );

  assert.equal(
    formatPreflightLine({
      needsModelSelection:false,
      estimate:{status:'no_data'},
      balance:{source:'workbuddy',amount:null,state:'unavailable'}
    }),
    '暂无历史可预估 · WorkBuddy 余额未知'
  );

  assert.equal(
    formatPreflightLine({
      needsModelSelection:false,
      estimate:{status:'ok',basis:'exact',samples:3,lowCredits:5,highCredits:5},
      balance:{source:'antigravity',amount:null,state:'not_applicable'}
    }),
    '预计每轮 5 积分（同模型同环境 3 轮）'
  );

  assert.equal(
    formatPreflightLine({
      needsModelSelection:true,
      estimate:{status:'ok',basis:'exact',samples:8,lowCredits:12,highCredits:30},
      balance:{source:'workbuddy',amount:1680,state:'fresh'}
    }),
    ''
  );
});

test('C3 exhausted banner, stop label and EFF error messages',()=>{
  assert.equal(formatBudgetExhaustedBanner({state:'active',limitCredits:300}).visible,false);
  const banner=formatBudgetExhaustedBanner({state:'exhausted',limitCredits:300});
  assert.equal(banner.visible,true);
  assert.equal(banner.text,'本段预算 300 积分已用完，本轮已停下。');
  assert.equal(banner.continueLabel,'继续（再给 300）');

  assert.equal(stopLabel({kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'}),'预算用完');
  assert.equal(stopNote({kind:'cancelled',code:'EFF_BUDGET_EXHAUSTED',message:'本段积分预算已用完'}),'');

  assert.equal(effErrorMessage({code:'EFF_SESSION_BUSY'},'budget'),'运行中不能改额度，本轮结束后再改');
  assert.equal(effErrorMessage({code:'EFF_SESSION_BUSY'},'continue'),'上一轮还在收尾，稍后再点');
  assert.equal(effErrorMessage({code:'EFF_RESUME_UNAVAILABLE'},'continue'),'这个会话的上下文已经续不上，请新开会话');
});

test('C4 rate alert copy formats rate with one decimal place',()=>{
  assert.equal(
    formatRateAlert({creditsPerMinute:14.24,windowMs:600000}),
    '积分消耗较快：最近 10 分钟平均 14.2 积分/分钟'
  );
  assert.equal(formatRateAlert({creditsPerMinute:null}),'');
});

test('C5 low-balance confirmation detection and dialog copy',()=>{
  const payload={status:'confirmation_required',code:'EFF_LOW_BALANCE',source:'workbuddy',balance:420,threshold:500};
  assert.equal(isLowBalanceConfirmation(payload),true);
  assert.equal(isLowBalanceConfirmation({status:'started'}),false);

  const dlg=formatLowBalanceDialog(payload,'Kimi-K3.1-Pro');
  assert.equal(dlg.title,'余额低于 500');
  assert.equal(dlg.body,'WorkBuddy 余额只剩 420 积分。仍要用 Kimi-K3.1-Pro 发送吗？');
  assert.equal(dlg.cancelText,'取消');
  assert.equal(dlg.confirmText,'仍然发送');
});

test('C6 efficiency line, warning threshold, null omission, tooltips and turn-end estimate',()=>{
  assert.equal(formatTurnEstimatedCredits(null,12.34),'≈估算 12.3 积分');
  assert.equal(formatTurnEstimatedCredits(5,12.34),'');
  assert.equal(formatTurnEstimatedCredits(null,null),'');

  const normal=formatEfficiencyLine({
    avgCallsPerMainRequest:1.8,
    consecutiveSingleEditRatio:0.23,
    avgContextTokens:185000,
    maxContextTokens:296000,
    estimatedCredits:371,
    creditsPerRequest:1.2,
    nudgeCount:0,
    truncatedChars:0
  });
  assert.equal(
    normal.text,
    '每请求 1.8 个调用 · 连续单改 23% · 平均上下文 185K · 峰值 296K · 估算 371 积分（1.2/请求）'
  );
  assert.equal(normal.segments.find(s=>s.key==='singleEdit').warn,false);
  assert.equal(normal.tooltip.split('\n').length,5);

  const warnWithExtras=formatEfficiencyLine({
    avgCallsPerMainRequest:1.2,
    consecutiveSingleEditRatio:0.35,
    avgContextTokens:null,
    maxContextTokens:null,
    estimatedCredits:null,
    creditsPerRequest:null,
    nudgeCount:5,
    truncatedChars:120000
  });
  assert.equal(warnWithExtras.text,'每请求 1.2 个调用 · 连续单改 35% · 提示 5 次 · 截断 120K 字');
  assert.equal(warnWithExtras.segments.find(s=>s.key==='singleEdit').warn,true);
  assert.equal(warnWithExtras.tooltip.split('\n').length,4);

  const border30=formatEfficiencyLine({consecutiveSingleEditRatio:0.3});
  assert.equal(border30.segments[0].warn,false);

  assert.equal(formatEfficiencyLine({avgCallsPerMainRequest:null,consecutiveSingleEditRatio:null,nudgeCount:0,truncatedChars:0}),null);

  const m=new SessionMetrics();
  m.feed({type:'usage',turnId:'t1',at:'2026-12-14T10:00:00Z',data:{prompt_tokens:1000,completion_tokens:100},eff:{estimatedCredits:12.3}});
  assert.equal(m.turn('t1').credits,null);
  assert.equal(m.turn('t1').estimatedCredits,12.3);
});

test('C7 request economy settings render 5 toggles, 3 numbers, disabled state and single-field patches',()=>{
  const html=startupPageHtml(DEFAULT_STARTUP_PREFERENCES);
  assert.match(html,/请求优化/);
  for(const key of ['batchRules','nudges','sanitize','truncate','shape']){
    assert.ok(html.includes(`data-startup-toggle="requestEconomy.${key}"`),`missing toggle ${key}`);
  }
  for(const key of ['threshold','head','tail']){
    assert.ok(html.includes(`data-economy-number="${key}"`),`missing number ${key}`);
  }
  assert.deepEqual(startupPatchFromPath('requestEconomy.nudges',false),{requestEconomy:{nudges:false}});
  assert.deepEqual(economyNumberPatch('threshold',60000),{requestEconomy:{threshold:60000}});

  const disabledPrefs=mergeStartupPreferences(DEFAULT_STARTUP_PREFERENCES,{requestEconomy:{truncate:false}});
  assert.equal(activeStartupPreset(disabledPrefs),'cold');
  const disabledHtml=startupPageHtml(disabledPrefs);
  assert.match(disabledHtml,/data-economy-number="threshold"[^>]*disabled/);
  assert.match(disabledHtml,/data-economy-number="head"[^>]*disabled/);
  assert.match(disabledHtml,/data-economy-number="tail"[^>]*disabled/);
});

test('F-01 v2 budget chip settled actual shows actual basis, estimate and actual tooltip',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:996,remainingCredits:2004,
    estimatedCredits:822,actualCredits:996,basis:'actual',reconciliation:'settled',
    calibration:'measured',hasImputation:false,discrepancyWarning:false
  }});
  assert.equal(chip.text,'已用 996 / 3000（实扣）');
  assert.equal(chip.tone,'normal');
  assert.ok(Math.abs(chip.progress-996/3000)<1e-9);
  assert.match(chip.title,/已按实扣计入/);
  assert.match(chip.title,/估算：822/);
  assert.match(chip.title,/实扣：996/);
});

test('F-02 v2 budget chip pending shows observed, pending and settlement delay',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:1057,remainingCredits:1943,
    estimatedCredits:980,observedCredits:800,pendingCredits:257,basis:'actual_plus_estimate',
    reconciliation:'pending',reason:'settlement_pending'
  }});
  assert.equal(chip.text,'已用 1057 / 3000（实扣+待结）');
  assert.equal(chip.tone,'normal');
  assert.match(chip.title,/已观察实扣：800/);
  assert.match(chip.title,/待结算约 257/);
  assert.match(chip.title,/延迟 1–3 分钟/);
});

test('F-03 v2 budget chip estimate with uncalibrated and imputation tags keeps reason and no fake zero',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:313,remainingCredits:2687,
    estimatedCredits:313,actualCredits:null,basis:'estimate',reconciliation:'unavailable',
    reason:'concurrent_sessions',calibration:'uncalibrated',uncalibratedModelKeys:['workbuddy:glm-5.4'],hasImputation:true
  }});
  assert.equal(chip.text,'已用 313 / 3000（估算 · 未校准·含估计）');
  assert.equal(chip.tone,'normal');
  assert.match(chip.title,/同源有其他会话在运行/);
  assert.match(chip.title,/未校准/);
  assert.match(chip.title,/含估计/);
  assert.ok(!chip.title.includes('实扣：0'));
});

test('F-04 v2 budget chip discrepancy warning is red and marked 偏差大',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:996,remainingCredits:2004,
    estimatedCredits:313,actualCredits:996,basis:'actual',reconciliation:'settled',discrepancyWarning:true
  }});
  assert.equal(chip.text,'已用 996 / 3000（实扣） · 偏差大');
  assert.equal(chip.tone,'red');
  assert.match(chip.title,/相差超过 1.5 倍/);
});

test('F-05 v2 budget chip near limit turns amber',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:2480,remainingCredits:520,
    basis:'actual',reconciliation:'settled'
  }});
  assert.equal(chip.text,'已用 2480 / 3000（实扣）');
  assert.equal(chip.tone,'amber');
  assert.ok(Math.abs(chip.progress-2480/3000)<1e-9);
});

test('F-06 v2 exhausted chip keeps unclamped segment amount and full progress',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'exhausted',limitCredits:3000,segmentUsedCredits:3008,remainingCredits:0,
    basis:'actual',reconciliation:'settled'
  }});
  assert.equal(chip.text,'预算已用完 · 3008 / 3000（实扣）');
  assert.equal(chip.tone,'red');
  assert.equal(chip.progress,1);
});

test('F-07 v2 unset budget chip surfaces discrepancy warning',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'unset',estimatedCredits:313,actualCredits:996,discrepancyWarning:true
  }});
  assert.equal(chip.text,'预算 不限 · 实扣偏差');
  assert.equal(chip.tone,'red');
});

test('F-08 new-session chip notes uncalibrated pricing',()=>{
  const chip=formatBudgetChip({mode:'new',preflightBudget:{supported:true,required:true,defaultCredits:300},preflightEstimate:{calibration:'uncalibrated'}});
  assert.equal(chip.text,'预算 300');
  assert.equal(chip.accentBorder,true);
  assert.match(chip.title,/当前模型单价未校准/);
});

test('F-09 v2 unknown budget chip shows unknown amount and unpriced reason',()=>{
  const chip=formatBudgetChip({mode:'session',budget:{
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:null,basis:'unknown',
    reconciliation:'unavailable',reason:'unpriced_usage'
  }});
  assert.equal(chip.text,'已用 未知 / 3000');
  assert.equal(chip.progress,null);
  assert.match(chip.title,/缺少有效计价信息/);
});

test('F-10 budget menu summary combines settled budget and session discrepancy',()=>{
  const summary=formatBudgetMenuSummary({
    version:2,state:'active',limitCredits:3000,segmentUsedCredits:996,remainingCredits:2004,
    estimatedCredits:822,actualCredits:996,basis:'actual',reconciliation:'settled',
    calibration:'measured',hasImputation:false
  },{
    version:2,comparisonEstimatedCredits:312.56,comparisonActualCredits:996.16,
    discrepancyRatio:3.187,discrepancyWarning:true,discrepancyDirection:'actual_higher',
    hasImputation:true,calibration:'uncalibrated'
  });
  assert.equal(summary.usedLine,'996 / 3000 积分');
  assert.equal(summary.basisLabel,'实扣');
  assert.ok(summary.estimateTags.includes('含估计'));
  assert.ok(summary.estimateTags.includes('未校准'));
  assert.equal(summary.discrepancy.warn,true);
  assert.equal(summary.discrepancy.tone,'danger');
  assert.equal(summary.discrepancy.shortText,'实扣高于估算 3.2倍');
  assert.match(summary.discrepancy.detailText,/313/);
  assert.match(summary.discrepancy.detailText,/996/);
  assert.equal(summary.showScopeFoot,true);
});

test('F-11 budget menu summary unavailable shows reason instead of zero',()=>{
  const summary=formatBudgetMenuSummary({
    version:2,state:'active',reconciliation:'unavailable',reason:'concurrent_sessions',
    actualCredits:null,observedCredits:null,estimatedCredits:313,basis:'estimate'
  });
  assert.equal(summary.actualText,'暂不可用');
  assert.match(summary.actualNote,/同源有其他会话在运行/);
  assert.ok(!JSON.stringify(summary).includes('0 积分'));
});

test('F-12 budget menu summary not_applicable hides scope footnote',()=>{
  const summary=formatBudgetMenuSummary({
    version:2,state:'active',reconciliation:'not_applicable',reason:'unsupported_source',basis:'estimate'
  });
  assert.equal(summary.actualText,'不适用');
  assert.match(summary.actualNote,/不支持会话余额对账/);
  assert.equal(summary.showScopeFoot,false);
});

test('F-13 v2 exhausted banner uses actual basis and discrepancy warning',()=>{
  const banner=formatBudgetExhaustedBanner({
    version:2,state:'exhausted',limitCredits:3000,segmentUsedCredits:3008,basis:'actual',discrepancyWarning:true
  });
  assert.equal(banner.visible,true);
  assert.equal(banner.tone,'danger');
  assert.match(banner.text,/3000 积分已用完/);
  assert.match(banner.text,/实扣 3008 积分/);
  assert.match(banner.text,/相差超过 1.5 倍/);
  assert.equal(banner.continueLabel,'继续（再给 3000）');
});

test('F-14 v2 exhausted banner estimate basis includes imputation, calibration and reason',()=>{
  const banner=formatBudgetExhaustedBanner({
    version:2,state:'exhausted',limitCredits:3000,segmentUsedCredits:3005,basis:'estimate',
    reason:'concurrent_sessions',hasImputation:true,calibration:'uncalibrated'
  });
  assert.equal(banner.visible,true);
  assert.equal(banner.tone,'danger');
  assert.match(banner.text,/按估算 3005 积分/);
  assert.match(banner.text,/含估计/);
  assert.match(banner.text,/未校准/);
  assert.match(banner.text,/同源有其他会话在运行/);
});

test('F-15 v2 exhausted banner actual_plus_estimate basis copy',()=>{
  const banner=formatBudgetExhaustedBanner({
    version:2,state:'exhausted',limitCredits:3000,segmentUsedCredits:3012,basis:'actual_plus_estimate'
  });
  assert.equal(banner.tone,'danger');
  assert.match(banner.text,/实扣\+待结算共 3012 积分/);
});

test('F-16 turn credits segment settled discrepancy includes tags and ratio suffix',()=>{
  const turnCredits={
    version:2,estimatedCredits:31,actualCredits:99,basis:'actual',reconciliation:'settled',
    discrepancyWarning:true,discrepancyDirection:'actual_higher',discrepancyRatio:3.19,
    hasImputation:true,calibration:'uncalibrated'
  };
  const seg=formatTurnCreditsSegment(null,null,turnCredits);
  assert.ok(seg.text.includes('估算 31 积分（含估计·未校准）'));
  assert.ok(seg.text.includes('实扣 99（3.2倍）'));
  assert.equal(seg.tone,'danger');
});

test('F-17 turn credits segment mixed_turns keeps estimate and explains',()=>{
  const seg=formatTurnCreditsSegment(null,null,{
    version:2,estimatedCredits:82,actualCredits:null,basis:'estimate',reconciliation:'unavailable',reason:'mixed_turns'
  });
  assert.equal(seg.text,'估算 82 积分');
  assert.equal(seg.tone,'normal');
  assert.match(seg.title,/覆盖多轮/);
});

test('F-18 turn credits segment pending without observed amount',()=>{
  const seg=formatTurnCreditsSegment(null,null,{
    version:2,estimatedCredits:82,observedCredits:null,actualCredits:null,
    basis:'actual_plus_estimate',reconciliation:'pending',reason:'settlement_pending'
  });
  assert.equal(seg.text,'估算 82 积分 · 实扣待结算');
  assert.equal(seg.tone,'normal');
  assert.match(seg.title,/延迟 1–3 分钟/);
});

test('F-19 efficiency v2 settled discrepancy adds estimate, actual and discrepancy segments',()=>{
  const info=formatEfficiencyLine({
    credits:{
      version:2,estimatedCredits:312.56,totalRequests:91,actualCredits:996.16,basis:'actual',
      reconciliation:'settled',hasImputation:true,calibration:'uncalibrated',
      uncalibratedModelKeys:['workbuddy:glm-5.4'],comparisonEstimatedCredits:312.56,
      comparisonActualCredits:996.16,discrepancyRatio:3.187,discrepancyWarning:true,
      discrepancyDirection:'actual_higher'
    }
  });
  const est=info.segments.find(s=>s.key==='creditsEstimate');
  const actual=info.segments.find(s=>s.key==='creditsActual');
  const disc=info.segments.find(s=>s.key==='creditsDiscrepancy');
  assert.ok(est);
  assert.match(est.text,/估算 313 积分/);
  assert.match(est.text,/3\.43\/请求/);
  assert.match(est.text,/含估计/);
  assert.match(est.text,/未校准/);
  assert.ok(actual);
  assert.equal(actual.text,'实扣 996 积分');
  assert.ok(disc);
  assert.equal(disc.text,'实扣高于估算 3.2倍');
  assert.equal(disc.tone,'danger');
  assert.equal(disc.warn,true);
  assert.match(info.tooltip,/可能原因/);
});

test('F-20 efficiency v2 estimate_higher discrepancy uses warn tone',()=>{
  const info=formatEfficiencyLine({
    credits:{
      version:2,estimatedCredits:500,totalRequests:1,actualCredits:200,basis:'actual',reconciliation:'settled',
      comparisonEstimatedCredits:500,comparisonActualCredits:200,discrepancyRatio:2.5,
      discrepancyWarning:true,discrepancyDirection:'estimate_higher'
    }
  });
  const disc=info.segments.find(s=>s.key==='creditsDiscrepancy');
  assert.ok(disc);
  assert.equal(disc.text,'估算高于实扣 2.5倍');
  assert.equal(disc.tone,'warn');
  assert.equal(disc.warn,true);
});

test('F-21 efficiency v2 pending and unavailable actual segments never show zero',()=>{
  const pending=formatEfficiencyLine({credits:{
    version:2,estimatedCredits:313,totalRequests:1,basis:'estimate',reconciliation:'pending',
    observedCredits:null,actualCredits:null,reason:'settlement_pending'
  }});
  const pendingActual=pending.segments.find(s=>s.key==='creditsActual');
  assert.equal(pendingActual.text,'实扣待结算（1–3 分钟延迟）');
  assert.ok(!pending.text.includes('实扣 0'));

  const unavailable=formatEfficiencyLine({credits:{
    version:2,estimatedCredits:313,totalRequests:1,basis:'estimate',reconciliation:'unavailable',
    reason:'concurrent_sessions',actualCredits:null
  }});
  const unavailableActual=unavailable.segments.find(s=>s.key==='creditsActual');
  assert.equal(unavailableActual.text,'实扣暂不可用（同源多会话）');
  assert.ok(!unavailable.text.includes('实扣 0'));
});

test('F-22 preflight line shows imputation and calibration tags',()=>{
  const ok=formatPreflightLine({estimate:{
    status:'ok',basis:'exact',samples:8,lowCredits:12,highCredits:30,calibration:'uncalibrated',hasImputation:true
  }});
  assert.match(ok,/含估计 · 未校准/);
  const noData=formatPreflightLine({estimate:{status:'no_data',calibration:'uncalibrated'}});
  assert.match(noData,/暂无历史可预估（单价未校准）/);
});

test('F-23 top balance meta reports stale snapshot, pending settlement and concurrent sessions',()=>{
  const now=Date.parse('2026-12-18T10:06:00Z');
  const stale=formatTopBalanceMeta({balance:4597,fetchedAt:'2026-12-18T10:00:00Z'},'workbuddy',{version:2,reconciliation:'settled'},now);
  assert.equal(stale.stale,true);
  assert.match(stale.extraTip,/超过 5 分钟/);

  const pending=formatTopBalanceMeta({balance:4597,fetchedAt:'2026-12-18T10:06:00Z'},'workbuddy',{version:2,reconciliation:'pending'},now);
  assert.match(pending.extraTip,/延迟 1–3 分钟/);

  const concurrent=formatTopBalanceMeta({balance:4597,fetchedAt:'2026-12-18T10:06:00Z'},'workbuddy',{version:2,reconciliation:'unavailable',reason:'concurrent_sessions'},now);
  assert.match(concurrent.extraTip,/多个会话运行/);
});

test('F-24 SessionMetrics reads total estimated credits and imputation flag',()=>{
  const m=new SessionMetrics();
  m.feed({type:'usage',turnId:'t1',at:'2026-12-18T10:00:00Z',data:{prompt_tokens:1000,completion_tokens:100},eff:{estimatedCredits:10,estimatedTotalCredits:15.5,hasImputation:true}});
  assert.equal(m.turn('t1').estimatedCredits,15.5);
  assert.equal(m.turn('t1').hasImputation,true);
});

test('F-25 all credit reasons have full and short Chinese text',()=>{
  const reasons=[
    'no_anchor','balance_unavailable','stale_balance','settlement_pending','concurrent_sessions',
    'previous_session_pending','unattributed_request','native_activity','account_changed','balance_increased',
    'non_monotonic_snapshot','mixed_turns','mixed_segments','process_restart','legacy_history',
    'unpriced_usage','unsupported_source'
  ];
  for(const reason of reasons){
    const full=formatCreditReason(reason),short=formatCreditReason(reason,{short:true});
    assert.ok(full&&/[一-鿿]/.test(full),`missing full text for ${reason}`);
    assert.ok(short&&/[一-鿿]/.test(short),`missing short text for ${reason}`);
  }
});
