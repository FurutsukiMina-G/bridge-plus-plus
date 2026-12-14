import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBudgetChip,
  formatPreflightLine,
  formatBudgetExhaustedBanner,
  formatRateAlert,
  isLowBalanceConfirmation,
  formatLowBalanceDialog,
  formatTurnEstimatedCredits,
  formatEfficiencyLine,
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
