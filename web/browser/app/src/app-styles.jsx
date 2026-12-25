import { createGlobalStyle } from "styled-components";

export const AppStyles = createGlobalStyle`
:root{font-family:Manrope,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#f2f6f4;background:#071c22;font-synthesis:none;text-rendering:optimizeLegibility;--ink:#f2f6f4;--muted:#a6b8b5;--dim:#718b89;--line:rgba(184,219,210,.16);--surface:#0b252b;--surface-raised:#103139;--mint:#b7f34a;--aqua:#71e5d3;--danger:#ff977f;--mono:"DM Mono",ui-monospace,SFMono-Regular,Menlo,monospace}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;min-width:320px;background:radial-gradient(ellipse at 75% 0%,rgba(25,102,101,.22),transparent 42%),#071c22;color:var(--ink);font-size:15px;line-height:1.55}button,input,select{font:inherit}button,a{touch-action:manipulation}a{color:inherit;text-decoration:none}button{cursor:pointer}.site-shell{min-height:100vh}.topbar{height:76px;display:flex;align-items:center;justify-content:space-between;padding:0 max(5vw,24px);border-bottom:1px solid rgba(184,219,210,.1);background:rgba(7,28,34,.8);backdrop-filter:blur(16px)}.brand{display:flex;gap:11px;align-items:center;font-size:13px;font-weight:800;letter-spacing:.04em}.brand-mark{display:grid;place-items:center;width:31px;height:31px;border-radius:9px;background:var(--mint);color:#17251a;font-family:var(--mono);font-size:12px}.topbar nav{display:flex;gap:36px;color:#c7d7d3;font-size:13px}.topbar nav a:hover,.text-link:hover{color:var(--mint)}.account-nav{min-width:144px;display:flex;align-items:center;justify-content:flex-end;gap:12px}.signed-in-label{color:var(--aqua);font-size:12px}.page-container{max-width:1160px;margin:auto;padding:0 26px}.hero-section{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(320px,.85fr);gap:8%;align-items:center;padding:90px 0 72px}.eyebrow{margin:0 0 14px;color:var(--aqua);font:500 10px/1.4 var(--mono);letter-spacing:.16em}.hero-copy .eyebrow{display:flex;align-items:center;gap:9px}.status-dot,.live-pill i,.run-indicator i{width:7px;height:7px;border-radius:50%;display:inline-block;background:var(--mint);box-shadow:0 0 13px rgba(183,243,74,.8)}h1,h2,h3,p{margin-top:0}.hero-copy h1{max-width:650px;margin:0;font-size:clamp(42px,6.2vw,74px);line-height:1.04;letter-spacing:-.065em;font-weight:700}.hero-copy h1 span{color:var(--mint)}.hero-lede{max-width:580px;margin:24px 0 27px;color:#b5c7c3;font-size:16px;line-height:1.7}.hero-actions{display:flex;align-items:center;gap:23px}.button{border:1px solid transparent;border-radius:9px;padding:10px 16px;font-weight:700;font-size:12px;transition:transform .15s,background .15s,border-color .15s}.button:hover:not(:disabled){transform:translateY(-1px)}.button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid var(--aqua);outline-offset:3px}.button:disabled{opacity:.48;cursor:not-allowed}.button-primary{background:var(--mint);color:#14231a}.button-primary:hover:not(:disabled){background:#c9ff6a}.button-large{padding:14px 18px;font-size:13px}.button-quiet{background:transparent;border-color:var(--line);color:#d7e5e1}.button-quiet:hover{border-color:rgba(183,243,74,.45);color:var(--mint)}.button-secondary{background:var(--aqua);color:#062229}.button-light{background:#dcece7;color:#17343a}.button-dark{background:#132328;color:white;border-color:rgba(255,255,255,.2)}.button-stop{background:#482d2a;color:#ffb0a0;border-color:rgba(255,151,127,.23)}.text-link{font-size:12px;color:#d0dfdb}.guest-note{margin:15px 0 0;color:var(--dim);font-size:11px}.hero-card{position:relative;overflow:hidden;padding:23px 25px 17px;border:1px solid rgba(164,220,201,.18);border-radius:16px;background:linear-gradient(145deg,rgba(18,58,63,.96),rgba(9,35,41,.98));box-shadow:0 28px 80px rgba(0,0,0,.22)}.card-topline{display:flex;align-items:center;justify-content:space-between;color:#a5c1ba;font:500 9px var(--mono);letter-spacing:.14em}.live-pill{display:flex;align-items:center;gap:7px;padding:5px 8px;border-radius:20px;background:rgba(183,243,74,.08);color:#d1f78b;font-size:8px}.live-pill i{width:5px;height:5px}.program-art{height:250px;position:relative;display:grid;place-items:center}.program-grid{width:174px;height:174px;display:grid;grid-template-columns:repeat(4,1fr);gap:7px;transform:rotate(-10deg);position:relative;z-index:2}.program-grid span{display:grid;place-items:center;border:1px solid rgba(137,240,217,.22);border-radius:7px;background:linear-gradient(140deg,rgba(42,108,102,.8),rgba(11,43,49,.95));color:#bdff77;font:500 17px var(--mono);box-shadow:0 5px 18px rgba(0,0,0,.2)}.program-grid span:nth-child(3n){color:#80ead7}.orbit{position:absolute;border:1px solid rgba(122,225,207,.16);border-radius:50%;transform:rotate(-18deg)}.orbit-one{width:275px;height:105px}.orbit-two{width:280px;height:205px;transform:rotate(52deg)}.orbit-core{position:absolute;z-index:3;right:20px;bottom:24px;padding:8px 11px;border:1px solid rgba(183,243,74,.27);border-radius:7px;background:#0a262c;color:var(--mint);font:500 11px var(--mono);box-shadow:0 4px 20px #071c22}.hero-stats{display:grid;grid-template-columns:1fr 1fr;border-top:1px solid var(--line);padding-top:15px}.hero-stats div{display:flex;flex-direction:column;gap:2px}.hero-stats strong{font-size:19px;letter-spacing:-.04em}.hero-stats span,.progress-note{color:var(--dim);font-size:10px}.progress-note{margin:13px 0 0}.capability-notice{display:flex;align-items:center;gap:11px;margin:0 0 25px;padding:13px 16px;border:1px solid rgba(113,229,211,.18);border-radius:9px;background:rgba(16,49,57,.52);font-size:11px}.capability-notice strong{color:var(--aqua)}.capability-notice span{color:var(--muted)}.capability-notice[role=alert]{border-color:rgba(255,151,127,.35)}.capability-notice[role=alert] strong{color:var(--danger)}.device-card{display:flex;justify-content:space-between;gap:24px;align-items:center;padding:23px 25px;margin:0 0 84px;border:1px solid var(--line);border-radius:13px;background:linear-gradient(115deg,#102f35,#0b252b)}.device-copy{max-width:660px}.device-copy h2{margin:0 0 8px;font-size:19px;letter-spacing:-.04em}.device-copy>p:not(.eyebrow){margin:0;color:var(--muted);font-size:12px}.device-actions{display:flex;flex-direction:column;align-items:flex-end;gap:8px;min-width:170px}.device-actions span{color:var(--dim);font-size:9px}.inline-status{color:var(--aqua)!important;margin-top:10px!important}.inline-error{color:var(--danger)!important;margin-top:10px!important}.calibration-results{display:flex;gap:25px;align-items:flex-start;margin-top:18px}.calibration-results div{display:flex;flex-direction:column;gap:3px}.calibration-results span{color:var(--dim);font-size:9px;text-transform:uppercase;letter-spacing:.08em}.calibration-results strong{font:500 12px var(--mono);color:var(--mint)}.calibration-results p{max-width:150px;margin:0;color:var(--dim);font-size:9px}.how-section{padding:0 0 88px}.section-heading{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;margin-bottom:25px}.section-heading h2{margin:0;font-size:clamp(24px,3vw,34px);letter-spacing:-.05em}.section-heading .eyebrow{margin-bottom:7px}.steps-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:13px}.step-card{min-height:153px;padding:20px;border:1px solid var(--line);border-radius:11px;background:rgba(11,37,43,.72)}.step-card>span{color:var(--mint);font:500 10px var(--mono)}.step-card h3{margin:14px 0 7px;font-size:14px}.step-card p{margin:0;color:var(--muted);font-size:11px;line-height:1.65}.battery-note{display:flex;align-items:center;gap:8px;margin:20px 0 0;color:var(--dim);font-size:10px}.battery-note span{color:var(--mint)}.solve-section,.run-section,.leaderboard-section{padding:70px 0;border-top:1px solid var(--line)}.solve-heading{align-items:center}.guest-badge,.leaderboard-note{padding:7px 10px;border:1px solid rgba(183,243,74,.2);border-radius:20px;color:#c8ef8b;font-size:9px}.setup-card,.run-card{padding:25px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(145deg,#0c282e,#0b2228)}.setup-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:19px 22px}.field{display:flex;flex-direction:column;gap:7px;color:#d8e5e1;font-size:11px;font-weight:700}.field-wide{grid-column:1/-1}.field input,.field select{width:100%;min-height:42px;border:1px solid rgba(184,219,210,.2);border-radius:7px;padding:9px 11px;background:#071e24;color:var(--ink);font-size:12px}.field option{background:#0b252b}.field small{color:var(--dim);font-size:9px;font-weight:400;line-height:1.5}.deadline-grid{grid-template-columns:repeat(2,minmax(0,1fr));margin-top:10px}.deadline-preview,.run-output{white-space:pre-wrap;margin:10px 0 0;padding:14px;border:1px solid rgba(184,219,210,.1);border-radius:8px;background:#061a1f;color:#c5dad5;font:10px/1.7 var(--mono)}.setup-footer{display:flex;align-items:center;justify-content:space-between;gap:24px;padding-top:22px;margin-top:24px;border-top:1px solid var(--line)}.setup-footer p{max-width:570px;margin:0;color:var(--muted);font-size:10px}.setup-footer strong{color:var(--ink)}.run-indicator{display:flex;align-items:center;gap:7px;color:var(--aqua);font-size:10px}.run-indicator i{width:6px;height:6px}.run-controls{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:16px}.run-message{margin:10px 0;color:#d6e6e0;font-size:11px}.run-message-muted{color:var(--dim)}.run-output{min-height:76px}.section-intro{margin:-12px 0 20px;color:var(--muted);font-size:11px}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:11px;background:rgba(11,37,43,.7)}table{width:100%;border-collapse:collapse;text-align:left;white-space:nowrap}thead{background:rgba(26,66,68,.42);color:#9fbab3;font:500 9px var(--mono);letter-spacing:.08em;text-transform:uppercase}th,td{padding:14px 16px;border-bottom:1px solid rgba(184,219,210,.1)}tbody tr:last-child td,tbody tr:last-child th{border-bottom:0}tbody td{color:#bad0ca;font:11px var(--mono)}.rank-cell{color:var(--dim)}.alias-cell{font-size:11px;font-weight:700;color:var(--ink)}.total-cell{color:var(--mint);font-weight:500}.table-state{min-height:120px;display:flex;align-items:center;justify-content:center;gap:12px;border:1px dashed rgba(184,219,210,.18);border-radius:10px;color:var(--muted);font-size:11px}.table-error{flex-direction:column}.table-error p{margin:0}.snapshot-time{margin:10px 0 0;color:var(--dim);font-size:9px}.account-history-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;padding:36px 0 70px}.account-card,.history-card{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:20px;border:1px solid var(--line);border-radius:12px;background:var(--surface)}.account-card h3,.history-card h3{margin:0 0 6px;font-size:14px}.account-card p:not(.eyebrow),.history-card p:not(.eyebrow){margin:0;color:var(--muted);font-size:10px}.provider-actions{display:flex;flex-direction:column;gap:7px;min-width:175px}.provider-actions .button{width:100%}.history-card{display:block}.history-card ul{padding:0;list-style:none}.history-card li{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line);font-size:10px}.history-card li span{color:var(--aqua)}.diagnostic-lab{padding:20px 0 50px;border-top:1px solid var(--line);color:var(--dim)}.diagnostic-lab summary{cursor:pointer;font-size:10px}.diagnostic-card{margin:17px 0;padding:20px;border:1px dashed var(--line);border-radius:10px}.diagnostic-card h3{margin:0 0 5px;color:var(--muted);font-size:13px}.diagnostic-card>p{color:var(--dim);font-size:10px}.diagnostic-card .field{max-width:300px;margin:12px 0}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.footer{display:flex;justify-content:space-between;gap:20px;padding:20px max(5vw,24px);border-top:1px solid var(--line);color:var(--dim);font-size:9px}.footer span:first-child{color:#a7bfba;font-weight:700}

@media(max-width:760px){.topbar{height:64px;padding:0 18px}.topbar nav{display:none}.account-nav{min-width:0}.page-container{padding:0 18px}.hero-section{grid-template-columns:1fr;gap:35px;padding:58px 0 48px}.hero-copy h1{font-size:clamp(42px,12vw,65px)}.hero-card{max-width:500px;width:100%;justify-self:center}.program-art{height:210px}.device-card{align-items:flex-start;flex-direction:column;margin-bottom:62px}.device-actions{align-items:flex-start}.steps-grid{grid-template-columns:1fr}.step-card{min-height:0}.solve-section,.run-section,.leaderboard-section{padding:52px 0}.setup-grid{grid-template-columns:1fr}.field-wide{grid-column:auto}.setup-footer{align-items:flex-start;flex-direction:column}.setup-footer .button{width:100%}.section-heading{align-items:flex-start;flex-direction:column}.account-history-grid{grid-template-columns:1fr}.account-card{align-items:flex-start;flex-direction:column}.provider-actions{width:100%}.calibration-results{flex-wrap:wrap}.footer{flex-direction:column;gap:5px}.table-wrap{margin-right:-4px}th,td{padding:12px 11px}.deadline-grid{grid-template-columns:1fr}}

@media(max-width:760px){.topbar{height:auto;min-height:64px;flex-wrap:wrap;padding:8px 18px 0}.topbar nav{display:flex;order:3;flex:0 0 100%;gap:22px;overflow-x:auto;padding:10px 0 12px;white-space:nowrap;scrollbar-width:thin}.topbar nav a{flex:none;font-size:12px}.device-performance-page .device-card{margin-top:22px}}
.setup-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px;min-width:max-content}
.setup-actions .button{min-width:170px}
@media(max-width:760px){.setup-actions{width:100%;flex-direction:column}.setup-actions .button{width:100%}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none!important}}

.campaign-summary{display:flex;align-items:flex-start;gap:14px;padding:17px;border:1px solid rgba(113,229,211,.2);border-radius:9px;background:rgba(16,49,57,.46)}
.campaign-mark{display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:8px;background:rgba(183,243,74,.1);color:var(--mint);font:500 13px var(--mono)}
.campaign-summary strong{color:var(--ink);font-size:12px}
.campaign-summary p{margin:4px 0;color:var(--muted);font-size:10px;font-weight:400;line-height:1.55}
.campaign-summary small{color:var(--dim);font-size:9px;font-weight:400}
.account-overview{flex:1}
.account-signed{display:block}
.account-signed #account-logout{margin-top:20px}
.account-identity{display:flex;flex-direction:column;align-items:flex-start;gap:3px;max-width:480px;margin:0 0 19px;padding:13px 15px;border:1px solid rgba(113,229,211,.2);border-radius:9px;background:rgba(16,49,57,.46)}
.account-identity>span:first-child{color:var(--dim);font:500 9px var(--mono);letter-spacing:.1em;text-transform:uppercase}
.account-identity strong{color:var(--ink);font-size:14px;overflow-wrap:anywhere}
.account-identity .account-identity-email{color:var(--muted);font-size:11px;overflow-wrap:anywhere}
.account-identity .account-verified{margin-top:5px;padding:3px 7px;border-radius:20px;background:rgba(183,243,74,.08);color:#d1f78b;font-size:9px}
.brand-mark{display:block;width:34px;height:34px;flex:none;border-radius:9px;background:transparent;color:transparent;object-fit:contain}


.account-metrics{display:flex;gap:32px;margin-top:17px}
.account-metrics div{display:flex;flex-direction:column;gap:3px}
.account-metrics strong{color:var(--mint);font:500 15px var(--mono)}
.account-metrics span{color:var(--dim);font-size:9px}
.account-range-status{margin-top:24px;padding:17px;border:1px solid rgba(113,229,211,.16);border-radius:10px;background:rgba(4,28,33,.48)}
.account-range-status .personal-bests-heading p{margin-bottom:12px}
.account-range-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:9px}
.account-range-metrics div{display:flex;flex-direction:column;gap:5px;padding:12px;border:1px solid rgba(184,219,210,.1);border-radius:8px;background:rgba(12,39,45,.6)}
.account-range-metrics strong{color:var(--mint);font:500 17px var(--mono)}
.account-range-metrics span{color:var(--dim);font-size:9px;line-height:1.4}
.account-range-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:7px;margin:12px 0 0;padding:0;list-style:none}
.account-range-list li{display:flex;align-items:center;gap:9px;min-width:0;padding:9px 10px;border:1px solid rgba(184,219,210,.08);border-radius:7px;color:var(--muted);font-size:10px}
.account-range-list code{flex:none;color:#d1f78b;font:500 11px var(--mono);letter-spacing:.1em}
.account-range-list span{overflow-wrap:anywhere}
.personal-bests{margin-top:24px}
.personal-bests-heading h4{margin:0 0 4px;font-size:13px}
.personal-bests-heading p,.personal-bests-empty{margin:0 0 12px;color:var(--muted);font-size:10px}
.personal-bests .table-wrap{margin-top:12px}
.personal-bests th[scope=row]{color:#d8e5e1;font-size:10px;line-height:1.4;font-weight:700;text-transform:none;letter-spacing:0}
.program-cell{max-width:280px;overflow:hidden;text-overflow:ellipsis}
.program-cell code{color:#c9ef8b;font:10px/1.5 var(--mono)}
.account-history-grid{grid-template-columns:1fr}
[hidden]{display:none!important}
@media(max-width:760px){.account-metrics{gap:18px;flex-wrap:wrap}.account-range-status{padding:13px}.account-range-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.account-range-list{grid-template-columns:1fr}}
.calibration-results{flex-wrap:wrap}
.calibration-results .calibration-backend{min-width:160px}
.calibration-results small{margin-top:7px;color:var(--dim);font-size:9px;text-transform:uppercase;letter-spacing:.08em}
.calibration-results .estimate-value{font:500 13px var(--mono);color:var(--aqua)}
.calibration-results p{max-width:240px;margin:0;color:var(--dim);font-size:9px}

.generalization-page{max-width:1240px}
.generalization-input-card,.generalization-panel{padding:21px;border:1px solid var(--line);border-radius:12px;background:linear-gradient(145deg,rgba(13,48,54,.88),rgba(8,29,35,.95))}
.generalization-mode{display:flex;gap:18px;margin:0 0 16px;padding:0;border:0}
.generalization-mode legend{margin-bottom:7px;color:#d8e5e1;font-size:11px;font-weight:700}
.generalization-mode label{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:11px}
.generalization-mode input{accent-color:var(--mint)}
.generalization-form-row{display:grid;grid-template-columns:minmax(0,1fr) 150px auto auto;gap:12px;align-items:end}
.generalization-form-row .field{min-width:0}
.generalization-form-row .field input,.generalization-form-row .field select{min-height:44px;font-family:var(--mono)}
.generalization-form-row>.button{min-height:44px;white-space:nowrap}
.generalization-help{margin:11px 0 0;color:var(--dim);font-size:10px;line-height:1.55}
.generalization-results{margin-top:36px}
.generalization-result-heading{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:16px}
.generalization-result-heading .eyebrow{margin-bottom:4px}
.generalization-result-heading h2{margin:0;font-size:24px;letter-spacing:-.04em}
.generalization-result-title{display:flex;align-items:center;gap:7px}
.generalization-status{padding:6px 10px;border:1px solid rgba(183,243,74,.25);border-radius:30px;color:var(--mint);font-size:10px}
.generalization-status.cycle{border-color:rgba(255,209,102,.3);color:#ffd166}
.generalization-status.error,.generalization-status.step-limit{border-color:rgba(255,151,127,.3);color:var(--danger)}
.generalization-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:14px}
.generalization-metrics>div{display:flex;min-width:0;flex-direction:column;gap:4px;padding:12px;border:1px solid var(--line);border-radius:8px;background:rgba(11,37,43,.6)}
.generalization-metrics span{color:var(--dim);font-size:9px;text-transform:uppercase;letter-spacing:.07em}
.generalization-metric-title{display:flex;min-height:15px;align-items:center;gap:5px}
.generalization-metric-title>span{color:var(--dim);font-size:9px;text-transform:uppercase;letter-spacing:.07em}
.generalization-metrics strong{overflow-wrap:anywhere;color:var(--ink);font:500 12px/1.45 var(--mono)}
.generalization-info{position:relative;z-index:2;display:inline-flex;flex:none;vertical-align:middle}
.generalization-info>summary{display:grid;width:16px;height:16px;place-items:center;list-style:none;border:1px solid rgba(113,229,211,.55);border-radius:50%;color:var(--aqua);cursor:pointer;font:700 10px/1 system-ui,sans-serif;text-transform:none;letter-spacing:0}
.generalization-info>summary::-webkit-details-marker{display:none}
.generalization-info>summary span{color:inherit;font:inherit;text-transform:none;letter-spacing:0}
.generalization-info>summary:hover,.generalization-info[open]>summary{background:rgba(113,229,211,.12);border-color:var(--aqua)}
.generalization-info>summary:focus-visible{outline:2px solid var(--mint);outline-offset:2px}
.generalization-info-content{position:absolute;top:calc(100% + 7px);left:0;z-index:30;display:block;width:min(240px,calc(100vw - 64px));padding:10px 11px;border:1px solid rgba(113,229,211,.4);border-radius:8px;background:#0b2930;box-shadow:0 8px 24px rgba(0,0,0,.4);color:var(--ink)!important;font:400 11px/1.5 system-ui,sans-serif!important;text-align:left;text-transform:none!important;letter-spacing:normal!important}
.generalization-metrics>div:nth-child(3n) .generalization-info-content{right:0;left:auto}
.generalization-layout{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);gap:13px}
.generalization-panel{min-width:0;padding:17px}
.generalization-panel-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}
.generalization-panel-heading h3{display:flex;align-items:center;gap:6px;margin:0;font-size:13px}
.generalization-panel-heading>span{color:var(--dim);font-size:9px;text-align:right}
.generalization-panel-heading .button{flex:none;padding:7px 10px;font-size:10px}
.generalization-memory{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:6px}
.generalization-cell{position:relative;display:flex;min-width:0;min-height:62px;flex-direction:column;align-items:center;justify-content:center;gap:1px;border:1px solid rgba(184,219,210,.16);border-radius:7px;background:#071e24}
.generalization-cell small{position:absolute;top:3px;left:5px;color:var(--dim);font:8px var(--mono)}
.generalization-cell strong{color:var(--ink);font:500 17px var(--mono)}
.generalization-cell>span{color:var(--dim);font:7px var(--mono);letter-spacing:.04em}
.generalization-cell.accessed{border-color:rgba(113,229,211,.5);background:rgba(31,93,88,.23)}
.generalization-cell.wildcard{border-style:dashed;border-color:rgba(183,243,74,.55);background:rgba(76,103,35,.16)}
.generalization-cell.wildcard strong,.generalization-cell.wildcard>span{color:var(--mint)}
.generalization-cell.range{border-color:rgba(255,209,102,.52);background:rgba(83,68,31,.2)}
.generalization-cell.range strong,.generalization-cell.range>span{color:#ffd166;font-size:9px}
.generalization-cell.operation{border-color:rgba(196,181,253,.55);background:rgba(62,50,98,.28)}
.generalization-cell.operation strong,.generalization-cell.operation>span{color:#c4b5fd;font-size:9px}
.generalization-cell.padding{border-color:rgba(184,219,210,.1);background:rgba(5,20,24,.58)}
.generalization-cell.padding strong,.generalization-cell.padding>span{color:var(--dim)}
.generalization-legend{display:grid;gap:6px;margin-top:13px;color:var(--muted);font-size:9px}
.generalization-legend span{display:flex;align-items:center;gap:7px}
.generalization-legend i{width:9px;height:9px;border-radius:3px}
.fixed-key{border:1px solid var(--aqua);background:rgba(31,93,88,.3)}
.wildcard-key{border:1px dashed var(--mint);background:rgba(76,103,35,.18)}
.operation-key{border:1px solid #c4b5fd;background:rgba(62,50,98,.28)}
.range-key{border:1px solid #ffd166;background:rgba(83,68,31,.2)}
.padding-key{border:1px solid rgba(184,219,210,.2);background:#071e24}
.generalization-access-summary{margin:12px 0 0;color:var(--muted);font-size:10px;line-height:1.55}
.generalization-pattern{display:block;padding:13px;border:1px solid rgba(184,219,210,.14);border-radius:8px;background:#061a1f;color:#e1eee9;font:11px/1.9 var(--mono);overflow-wrap:anywhere}
.generalization-family{margin:9px 0 0;color:var(--aqua);font-size:10px}
.generalization-spot-checks{margin-top:19px;padding-top:15px;border-top:1px solid var(--line)}
.generalization-spot-checks h4{margin:0 0 9px;font-size:11px}
.generalization-spot-checks p,.generalization-spot-checks small{color:var(--muted);font-size:9px;line-height:1.5}
.generalization-spot-checks ul{display:grid;gap:5px;margin:0 0 8px;padding:0;list-style:none}
.generalization-spot-checks li{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid rgba(184,219,210,.08);font-size:9px}
.generalization-spot-checks li span{color:var(--muted)}
.generalization-spot-checks li strong{color:var(--mint);font-weight:600;text-align:right}
.generalization-warning{margin-top:13px;padding:13px 15px;border:1px solid rgba(255,209,102,.23);border-radius:8px;background:rgba(83,68,31,.14);color:var(--muted);font-size:10px;line-height:1.6}
.generalization-warning strong{color:#ffd166}
@media(max-width:760px){.generalization-form-row{grid-template-columns:1fr 1fr}.generalization-candidate{grid-column:1/-1}.generalization-form-row>.button{width:100%}.generalization-layout{grid-template-columns:1fr}.generalization-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.generalization-metrics>div:nth-child(3n) .generalization-info-content{left:0;right:auto}.generalization-metrics>div:nth-child(2n) .generalization-info-content{right:0;left:auto}.generalization-input-card{padding:15px}.generalization-panel{padding:14px}}
@media(max-width:420px){.generalization-form-row{grid-template-columns:1fr}.generalization-candidate{grid-column:auto}.generalization-result-heading{align-items:flex-start;flex-direction:column}.generalization-memory{gap:4px}.generalization-cell{min-height:53px}.generalization-cell strong{font-size:15px}.generalization-cell>span{font-size:6px}}
.topbar nav a[aria-current=page]{color:var(--mint)}
.route-page{min-height:calc(100vh - 150px);padding-top:64px;padding-bottom:80px}
.route-heading{max-width:740px;margin:0 0 34px}
.route-heading h1{margin:0 0 12px;font-size:clamp(34px,5vw,54px);line-height:1.08;letter-spacing:-.06em}
.route-heading>p:last-child{max-width:620px;margin:0;color:var(--muted);font-size:13px}
.account-page .account-history-grid{padding:0;gap:14px}
.native-device-settings{align-items:stretch!important;flex-direction:column!important;gap:12px}
.native-device-settings h3{margin:0 0 6px}
.native-device-settings>div:first-child>p:last-child{max-width:620px;color:var(--muted);font-size:12px}
.native-device-list{display:grid;gap:8px;margin:0;padding:0;list-style:none}
.native-device-list li{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 14px;border:1px solid rgba(184,219,210,.12);border-radius:10px;background:rgba(4,23,27,.42)}
.native-device-list li>div{display:grid;gap:4px;min-width:0}
.native-device-list li span{color:var(--dim);font-size:10px}
@media(max-width:520px){.native-device-list li{align-items:flex-start;flex-direction:column}.native-device-list li .button{width:100%}}
.account-page-prompt{min-height:160px}
.account-page-prompt h2{margin:0 0 7px;font-size:18px}
.account-page-prompt .button{flex:none}
.login-page>.account-card{max-width:760px}
.dev-quick-login-card{align-items:stretch!important;flex-direction:column!important;max-width:760px;margin-bottom:16px;border-color:rgba(183,243,74,.28);background:linear-gradient(145deg,rgba(31,58,39,.52),#0b252b)}
.dev-quick-login-card h2{margin:0 0 8px;font-size:17px}
.dev-quick-login-controls{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px;align-items:end}
.dev-quick-login-controls .button{min-height:42px;white-space:nowrap}
.dev-login-ready{display:grid;gap:14px;margin-top:4px;padding:16px;border:1px solid rgba(113,229,211,.3);border-radius:11px;background:rgba(4,23,27,.42)}
.dev-login-ready-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dev-login-ready-heading strong,.dev-login-ready-heading span{display:block}
.dev-login-ready-heading strong{font-size:14px;color:var(--ink)}
.dev-login-ready-heading>div>span{margin-top:2px;color:var(--muted);font-size:11px}
.dev-login-one-time{flex:none;padding:5px 8px;border:1px solid rgba(183,243,74,.25);border-radius:20px;color:var(--mint);font:9px var(--mono);letter-spacing:.08em}
.dev-login-actions{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px}
.dev-login-actions .button{min-height:44px}
.dev-login-url{min-width:0;gap:6px;font-size:10px}
.dev-login-url input{width:100%;min-width:0;min-height:40px;border:1px solid rgba(184,219,210,.2);border-radius:7px;padding:9px 11px;background:#061b20;color:#c2ded7;font:11px/1.5 ui-monospace,SFMono-Regular,monospace}
.dev-login-copy-status{margin:0!important;color:var(--muted)!important;font-size:11px!important}
.dev-login-copy-status:not(:empty){color:var(--aqua)!important}
.auth-card{align-items:stretch!important;flex-direction:column!important;max-width:760px;margin-bottom:16px}
.auth-card h2{margin:0 0 8px;font-size:17px}
.auth-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:end}
.auth-form .button{min-height:42px}
.auth-notice{color:var(--mint)!important}
.auth-links{display:flex;gap:10px;flex-wrap:wrap}
.auth-links .button{width:auto;min-height:38px;padding:8px 12px}
.legacy-provider-auth{max-width:760px;padding:17px 0;border-top:1px solid var(--line)}
.legacy-provider-auth>p:not(.eyebrow){color:var(--muted);font-size:11px}
.legacy-provider-auth .account-card{padding:0;border:0;background:transparent}
@media(max-width:760px){.auth-form,.dev-quick-login-controls{grid-template-columns:1fr}.dev-login-actions{grid-template-columns:1fr}.dev-login-ready{padding:13px}}
.leaderboard-page .leaderboard-section{padding-top:24px;border-top:1px solid var(--line)}
.run-launch-card .setup-grid{display:block}
.run-launch-card .campaign-summary{margin-bottom:0}
.run-launch-note{margin:0;color:var(--muted);font-size:11px}
.run-mode-picker{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:0;padding:0;border:0}
.run-mode-picker legend{grid-column:1/-1;margin-bottom:3px;color:#d8e5e1;font-size:12px;font-weight:700}
.run-mode-option{display:flex;align-items:flex-start;gap:11px;min-height:84px;padding:14px;border:1px solid var(--line);border-radius:9px;background:rgba(7,30,36,.72);cursor:pointer}
.run-mode-option:has(input:checked){border-color:rgba(183,243,74,.6);background:rgba(41,70,42,.32);box-shadow:inset 0 0 0 1px rgba(183,243,74,.12)}
.run-mode-option input{flex:none;margin:3px 0 0;accent-color:var(--mint)}
.run-mode-option span{display:flex;flex-direction:column;gap:4px}
.run-mode-option strong{font-size:11px}
.run-mode-option small{color:var(--muted);font-size:10px;font-weight:400;line-height:1.5}
.mode-fields{display:grid;gap:14px;margin:0;padding:19px;border:1px solid rgba(98,184,178,.3);border-radius:11px;background:linear-gradient(135deg,rgba(12,49,55,.66),rgba(7,30,36,.62))}
.mode-fields legend{padding:0 7px;color:var(--aqua);font-size:12px;font-weight:700}
.mode-fields>small{color:var(--muted);font-size:10px;line-height:1.5}
.duration-control{display:grid;grid-template-columns:minmax(0,1fr) minmax(150px,.7fr);gap:14px;max-width:540px}
.duration-fields .field,.until-fields .field{margin:0}
.duration-fields .field input,.duration-fields .field select,.until-fields .field select{margin-top:7px}
.until-condition{max-width:440px}
.until-fields #solve-count-label{max-width:320px}
.until-fields #solve-deadline-fields{padding-top:4px}
.until-fields .deadline-preview{margin-bottom:0}
.schedule-fields{gap:15px;margin:0;padding:18px;border:1px solid var(--line);border-radius:10px}
.schedule-fields legend{padding:0 6px;color:var(--aqua);font-size:11px;font-weight:700}
.schedule-fields>small{color:var(--dim);font-size:10px;font-weight:400}
.schedule-days{display:flex;flex-wrap:wrap;gap:7px}
.schedule-days label{display:flex;align-items:center;gap:6px;padding:8px 10px;border:1px solid var(--line);border-radius:7px;color:#d8e5e1;font-size:10px;cursor:pointer}
.schedule-days input{accent-color:var(--mint)}
.schedule-time-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
.run-configuration-page .route-heading{margin-bottom:28px}
.run-configuration-page .setup-grid{gap:23px}
.run-configuration-page .setup-footer .button{flex:none}
@media(max-width:760px){
  .topbar{height:auto;min-height:64px;padding:10px 18px;gap:8px;flex-wrap:wrap}
  .topbar nav{display:flex;order:3;width:100%;justify-content:center;gap:clamp(16px,7vw,36px);padding-top:4px;font-size:12px}
  .account-nav{margin-left:auto}
  .route-page{padding-top:44px;padding-bottom:56px}
  .account-page-prompt{align-items:flex-start}
  .run-mode-picker{grid-template-columns:1fr}
  .schedule-time-grid{grid-template-columns:1fr}
  .duration-control{grid-template-columns:1fr}
}
.capability-error{align-items:flex-start;flex-direction:column}.capability-error>div:first-child{display:grid;gap:4px}.device-error{display:grid;gap:8px}.error-diagnostic-copy{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.error-diagnostic-copy .button{padding:7px 10px;font-size:10px}.error-diagnostic-copy>span{color:var(--muted);font-size:10px}.error-diagnostic-value{display:block;max-width:100%;overflow-wrap:anywhere;user-select:all;color:var(--dim);font:9px/1.5 var(--mono)}
.calibration-unavailable{max-width:340px}.calibration-unavailable strong{color:var(--danger)}.calibration-results .calibration-unavailable p{max-width:340px;color:var(--muted);font-size:10px;line-height:1.55}.calibration-unavailable .error-diagnostic-copy{margin-top:4px}
.speed-test-panel{margin-top:22px;padding-top:18px;border-top:1px solid var(--line)}.speed-test-panel h3{margin:0 0 5px;font-size:13px}.speed-test-panel>p{margin:0;color:var(--muted);font-size:10px}.speed-test-actions{display:flex;align-items:center;gap:11px;flex-wrap:wrap;margin-top:13px}.speed-test-actions>span,.speed-test-status>span,.speed-test-result>span,.speed-test-result small{color:var(--dim);font-size:9px}.speed-test-status,.speed-test-result{display:flex;flex-direction:column;gap:3px;margin-top:12px}.speed-test-status>span:first-child,.speed-test-result>span{color:var(--aqua)}.speed-test-result strong{color:var(--mint);font:500 14px var(--mono)}.speed-test-result small{font-size:10px}
.speed-test-result .environment-notice{max-width:520px;color:var(--danger);line-height:1.5}
.speed-test-results{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin-top:14px}.speed-test-backend{display:flex;flex-direction:column;gap:5px;min-width:0;padding:13px;border:1px solid var(--line);border-radius:8px;background:rgba(4,24,29,.38)}.speed-test-backend>span{color:var(--dim);font-size:9px;text-transform:uppercase;letter-spacing:.08em}.speed-test-backend strong{color:var(--mint);font:500 13px var(--mono)}.speed-test-backend small{color:var(--aqua);font-size:10px}.speed-test-backend p{margin:0;color:var(--muted);font-size:10px;line-height:1.5}.speed-test-backend.calibration-unavailable strong{color:var(--danger)}.speed-test-recommendation{grid-column:1/-1;margin:0;color:var(--muted);font-size:11px}.speed-test-recommendation strong{color:var(--mint)}.speed-test-results>.environment-notice{grid-column:1/-1;color:var(--danger);font-size:10px}
@media(max-width:560px){.speed-test-results{grid-template-columns:1fr}}
.speed-rate-chart{margin:8px 0 0;padding-top:8px;border-top:1px solid rgba(184,219,210,.1)}.speed-rate-chart figcaption{display:flex;justify-content:space-between;gap:8px;color:var(--muted);font-size:9px}.speed-rate-chart figcaption span{color:var(--aqua);white-space:nowrap}.speed-rate-chart svg{display:block;width:100%;height:auto;min-height:100px;margin-top:3px;overflow:visible}.speed-rate-chart line{stroke:rgba(184,219,210,.28);stroke-width:1}.speed-rate-chart line.speed-chart-gridline{stroke:rgba(184,219,210,.12);stroke-dasharray:3 4}.speed-rate-chart text{fill:var(--dim);font:8px var(--mono)}.speed-rate-chart polyline{fill:none;stroke:var(--mint);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.speed-rate-chart circle{fill:var(--aqua);stroke:#08262b;stroke-width:1.5}.speed-rate-chart>small{display:block;color:var(--dim);font-size:8px}.speed-test-live-charts .speed-test-backend{align-self:start}
.preflight-speed-test-live-charts{grid-template-columns:1fr;max-height:min(45vh,430px);overflow:auto;padding-right:5px}.preflight-speed-test-live-charts .speed-test-backend{padding:10px 12px}.preflight-speed-test-live-charts .speed-rate-chart svg{min-height:84px}
.device-page{max-width:1120px;margin:0 auto 70px}.device-page-heading{margin:0 0 26px}.device-page-heading h2{margin:0 0 10px;font-size:clamp(30px,4vw,44px);letter-spacing:-.055em;line-height:1.08}.device-page-heading>div>p:last-child{max-width:650px;margin:0;color:var(--muted);font-size:14px}.device-ready-banner{display:grid;grid-template-columns:56px minmax(0,1fr) auto;align-items:center;gap:18px;padding:22px 24px;margin-bottom:30px;border:1px solid rgba(113,229,211,.23);border-radius:15px;background:radial-gradient(ellipse at 100% 0,rgba(41,92,72,.35),transparent 60%),linear-gradient(120deg,#102f35,#0b252b)}.device-ready-banner.has-issue{border-color:rgba(255,151,127,.38);background:linear-gradient(120deg,rgba(94,50,41,.25),#0b252b)}.device-ready-icon{display:grid;place-items:center;width:52px;height:52px;border:1px solid rgba(113,229,211,.35);border-radius:50%;color:var(--aqua);background:rgba(113,229,211,.07);font:700 24px var(--mono)}.has-issue .device-ready-icon{border-color:rgba(255,151,127,.5);color:var(--danger)}.device-ready-copy{min-width:0}.device-ready-copy .eyebrow{margin-bottom:7px}.device-ready-copy h3{margin:0 0 5px;font-size:19px;letter-spacing:-.035em}.device-ready-copy>p:not(.eyebrow){margin:0;color:var(--muted);font-size:12px}.device-capabilities{display:flex;flex-wrap:wrap;gap:7px;margin-top:13px}.device-capabilities>span{display:inline-flex;align-items:center;gap:10px;padding:6px 9px;border:1px solid rgba(184,219,210,.14);border-radius:30px;background:rgba(4,23,27,.38);color:var(--muted);font-size:10px}.device-capabilities b{color:var(--dim);font-size:9px;font-weight:600}.device-capabilities .available b{color:var(--mint)}.device-capabilities .unavailable b{color:var(--danger)}.device-ready-actions{display:flex;flex-direction:column;align-items:stretch;gap:8px;min-width:150px}.device-ready-actions .button{text-align:center}.device-banner-detail{grid-column:2/-1;margin:0;color:var(--muted);font-size:11px;line-height:1.5}.device-banner-detail p{margin:0}.device-banner-detail .error-diagnostic-copy{margin-top:8px}.device-banner-detail.environment-notice{color:var(--danger)}.speed-test-section{padding:25px 26px 24px;border:1px solid var(--line);border-radius:15px;background:linear-gradient(145deg,rgba(13,40,47,.92),rgba(8,31,37,.94));box-shadow:0 22px 65px rgba(0,0,0,.12)}.speed-test-heading-row{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;padding-bottom:19px;border-bottom:1px solid var(--line)}.speed-test-heading-row .eyebrow{margin-bottom:7px}.speed-test-heading-row h3{margin:0 0 6px;font-size:21px;letter-spacing:-.04em}.speed-test-heading-row>div:first-child>p:last-child{margin:0;color:var(--muted);font-size:12px}.speed-test-heading-status{flex:none;padding-top:2px}.speed-live-pill,.speed-complete-pill,.speed-idle-pill{display:inline-flex;align-items:center;gap:7px;padding:6px 10px;border:1px solid rgba(183,243,74,.26);border-radius:30px;color:var(--mint);font:10px var(--mono);white-space:nowrap}.speed-live-pill i{width:6px;height:6px;border-radius:50%;background:var(--mint);box-shadow:0 0 10px rgba(183,243,74,.55)}.speed-complete-pill{color:var(--aqua);border-color:rgba(113,229,211,.24)}.speed-idle-pill{color:var(--muted);border-color:var(--line)}.speed-test-layout{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(250px,.8fr);gap:22px;padding-top:20px}.speed-test-main,.speed-test-side{min-width:0}.speed-test-empty{display:flex;gap:13px;align-items:flex-start;padding:19px;border:1px dashed rgba(184,219,210,.2);border-radius:11px;background:rgba(4,23,27,.28)}.speed-test-empty>span{display:grid;place-items:center;flex:none;width:31px;height:31px;border-radius:9px;background:rgba(113,229,211,.1);color:var(--aqua);font-size:18px}.speed-test-empty strong{font-size:13px}.speed-test-empty p{margin:4px 0 0;color:var(--muted);font-size:11px;line-height:1.55}.speed-test-status{margin:0;padding:16px;border:1px solid rgba(113,229,211,.19);border-radius:11px;background:rgba(4,23,27,.4)}.speed-test-status>strong{color:var(--ink);font-size:13px}.speed-test-status>span{display:block;margin-top:4px;color:var(--muted);font-size:10px}.speed-progress-track{height:5px;margin-top:13px;border-radius:9px;background:rgba(184,219,210,.13);overflow:hidden}.speed-progress-track i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,var(--aqua),var(--mint));transition:width .3s}.speed-test-side{padding:15px;border:1px solid rgba(184,219,210,.13);border-radius:11px;background:rgba(4,23,27,.28)}.speed-phase-list{display:grid}.speed-phase-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto;align-items:center;gap:5px 8px;padding:11px 0;border-bottom:1px solid rgba(184,219,210,.1)}.speed-phase-row:last-child{border-bottom:0}.speed-phase-mark{display:grid;place-items:center;color:var(--dim);font-size:13px}.speed-phase-name{font-size:11px;color:var(--muted)}.speed-phase-state{color:var(--dim);font:9px var(--mono);text-align:right}.speed-phase-row small{grid-column:2/-1;color:var(--aqua);font-size:9px}.speed-phase-row.is-active .speed-phase-mark,.speed-phase-row.is-active .speed-phase-name{color:var(--aqua)}.speed-phase-row.is-done .speed-phase-mark{color:var(--mint)}.speed-test-side .speed-test-actions{display:grid;gap:8px;margin-top:14px}.speed-test-side .speed-test-actions .button{width:100%;min-height:46px}.speed-test-side .speed-test-actions>span{font-size:9px;line-height:1.5}.speed-test-explainer{margin-top:14px;padding-top:12px;border-top:1px solid rgba(184,219,210,.1)}.speed-test-explainer summary{color:var(--dim);cursor:pointer;font-size:10px}.speed-test-explainer p{margin:9px 0 0;color:var(--muted);font-size:10px;line-height:1.6}.speed-test-live-charts{grid-template-columns:1fr;margin-top:14px}.speed-test-live-charts .speed-test-backend{padding:13px}.speed-test-results[role=status]{margin-top:14px}.speed-test-results .speed-test-backend{min-width:0}.speed-test-section .speed-test-recommendation{padding:13px;border:1px solid rgba(183,243,74,.18);border-radius:9px;background:rgba(183,243,74,.04);line-height:1.6}
@media(max-width:760px){.device-page{margin-bottom:48px}.device-page-heading{margin-bottom:20px}.device-page-heading h2{font-size:clamp(29px,8vw,38px)}.device-page-heading>div>p:last-child{font-size:12px}.device-ready-banner{grid-template-columns:42px minmax(0,1fr);gap:12px;padding:17px;margin-bottom:22px}.device-ready-icon{width:40px;height:40px;font-size:19px}.device-ready-copy h3{font-size:16px}.device-ready-copy>p:not(.eyebrow){font-size:11px}.device-capabilities{gap:5px;margin-top:10px}.device-capabilities>span{gap:6px;padding:5px 7px;font-size:9px}.device-ready-actions{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;min-width:0}.device-ready-actions .button{display:flex;align-items:center;justify-content:center;padding:10px 8px;font-size:11px}.device-banner-detail{grid-column:1/-1}.speed-test-section{padding:19px 16px}.speed-test-heading-row{gap:10px}.speed-test-heading-row h3{font-size:18px}.speed-test-heading-row>div:first-child>p:last-child{font-size:11px}.speed-idle-pill,.speed-complete-pill,.speed-live-pill{font-size:8px;padding:5px 7px}.speed-test-layout{grid-template-columns:1fr;gap:13px;padding-top:15px}.speed-test-side{order:-1;padding:12px}.speed-phase-row{padding:9px 0}.speed-test-empty{padding:15px}.speed-test-results{grid-template-columns:1fr}.speed-test-live-charts{grid-template-columns:1fr}.speed-test-recommendation{grid-column:auto}}
.emulator-page{max-width:1100px;margin:0 auto;padding:32px 24px}.emulator-editor,.emulator-machine,.emulator-history,.emulator-trace,.emulator-output{background:#fff;border:1px solid #d9e1e8;border-radius:14px;padding:20px;margin:18px 0}.emulator-editor label{display:block;font-weight:700;margin-bottom:8px}.emulator-editor textarea{box-sizing:border-box;width:100%;font:600 1.1rem ui-monospace,monospace;padding:12px;border:1px solid #adb9c5;border-radius:8px}.emulator-input-meta,.emulator-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px}.emulator-input-meta span{margin-right:auto}.emulator-provenance{padding:8px 0}.emulator-layout{display:grid;grid-template-columns:minmax(0,2fr) minmax(240px,1fr);gap:16px}.emulator-machine h2,.emulator-history h2,.emulator-trace h2{font-size:1.2rem}.emulator-registers{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:16px 0}.emulator-registers div{background:#f1f5f8;padding:12px;border-radius:8px}.emulator-registers small,.emulator-registers strong{display:block}.emulator-memory{display:grid;grid-template-columns:repeat(8,minmax(32px,1fr));gap:6px}.emulator-memory div{display:grid;text-align:center;padding:7px 4px;background:#f0f2f4;border:1px solid #d7dde2;border-radius:6px}.emulator-memory div.active{background:#dcf5e9;border-color:#23885c}.emulator-memory div.operand{outline:2px solid #e5b848}.emulator-memory small{color:#647482}.emulator-history ul{padding-left:18px}.emulator-history li{display:flex;justify-content:space-between;gap:8px;margin:8px 0}.emulator-tabs{display:flex;gap:8px;border-bottom:1px solid #ccd5dd}.emulator-tabs button{padding:12px;border:0;background:transparent;cursor:pointer}.emulator-tabs button[aria-selected=true]{border-bottom:3px solid #23885c;font-weight:700}.emulator-trace-row{width:100%;display:grid;text-align:left;gap:8px;padding:12px;margin:6px 0;border:1px solid #d9e1e8;border-radius:8px;background:#fff;cursor:pointer}.emulator-trace-row.selected{border-color:#23885c;background:#f3fbf7}.emulator-trace-row span{font:14px/1.5 ui-monospace,monospace}.emulator-trace-row i{color:#77828a;font-style:normal}.emulator-trace-row em{color:#18754d;font-style:normal;font-weight:700}.emulator-trace-row b.advance-two{color:#2867bd}.emulator-trace-row b.jump{color:#aa7800}.emulator-trace-row small{font-weight:400;color:#52616c}@media(max-width:760px){.emulator-layout{grid-template-columns:1fr}.emulator-page{padding:20px 12px}.emulator-registers{grid-template-columns:repeat(2,1fr)}.emulator-trace-row span{font-size:12px;overflow-wrap:anywhere}}
.emulator-trace{max-height:70vh;overflow:auto}

/* The emulator stays on the app's dark palette so its memory and trace remain legible. */
.emulator-page{color:var(--ink)}
.emulator-editor,.emulator-machine,.emulator-history,.emulator-trace,.emulator-output{color:var(--ink);background:#0b252b;border:1px solid #456166;border-radius:14px;padding:20px;margin:18px 0}
.emulator-editor label{color:#e6f0ed}
.emulator-editor textarea{background:#061a1f;color:#f2f6f4;border:1px solid #66858a;caret-color:var(--aqua)}
.emulator-editor textarea::placeholder{color:#a6b8b5;opacity:1}
.emulator-input-meta span,.emulator-provenance{color:#c4d5d1}
.emulator-provenance strong{color:#71e5d3}
.emulator-controls [role=status]{color:#b7f34a;font:500 12px var(--mono)}
.emulator-registers div{background:#12353b;border:1px solid #416469}
.emulator-registers small{color:#a6dcd3;letter-spacing:.06em}
.emulator-registers strong{color:#f2f6f4;font:600 20px var(--mono)}
.emulator-machine h2,.emulator-history h2,.emulator-trace h2,.emulator-output h2{color:#f2f6f4}
.emulator-memory div{background:#071c22;border:1px solid #587277;color:#f2f6f4}
.emulator-memory div.active{background:#244432;border-color:#b7f34a}
.emulator-memory div.operand{outline:2px solid #71e5d3;outline-offset:1px}
.emulator-memory small{color:#c1d2ce}
.emulator-memory strong{color:#f2f6f4;font:700 15px var(--mono)}
.emulator-memory div.active strong{color:#d6ff8d}
.emulator-history>p{color:#c4d5d1}
.emulator-history li>button:first-child{color:#71e5d3}
.emulator-history li>button:last-child{border:0;background:transparent;color:#ffb5a7;text-decoration:underline}
.emulator-tabs{border-color:#456166}
.emulator-tabs button{color:#d2e0dc}
.emulator-tabs button[aria-selected=true]{border-bottom-color:#b7f34a;color:#d6ff8d}
.emulator-trace>p,.emulator-output>p{color:#c4d5d1}
.emulator-trace-row{color:#f2f6f4;background:#071c22;border-color:#456166}
.emulator-trace-row:hover{border-color:#71e5d3;background:#0d3036}
.emulator-trace-row.selected{border-color:#71e5d3;background:#123a3e}
.emulator-trace-row strong{color:#f2f6f4}
.emulator-trace-row span{color:#d2e0dc}
.emulator-trace-row i{color:#a6b8b5}
.emulator-trace-row em{color:#b7f34a}
.emulator-trace-row b{color:#f2f6f4}
.emulator-trace-row b.advance-two{color:#8abaff}
.emulator-trace-row b.jump{color:#ffd166}
.emulator-trace-row small{color:#b9cbc6}
.emulator-output code{display:block;max-height:45vh;overflow:auto;padding:14px;border:1px solid #456166;border-radius:8px;background:#061a1f;color:#d6ff8d;font:500 13px/1.6 var(--mono);overflow-wrap:anywhere}
.emulator-page details>summary{color:#71e5d3;font-weight:700}
.emulator-page details>h2,.emulator-page details>p{color:#d2e0dc}
.emulator-page details li button{color:#71e5d3}
.emulator-editor :focus-visible,.emulator-tabs button:focus-visible,.emulator-trace-row:focus-visible{outline:3px solid #71e5d3;outline-offset:3px}
@media(max-width:760px){.emulator-layout{grid-template-columns:1fr}.emulator-page{padding:20px 12px}.emulator-registers{grid-template-columns:repeat(2,minmax(0,1fr))}.emulator-memory{grid-template-columns:repeat(4,minmax(40px,1fr))}.emulator-trace-row span{font-size:12px;overflow-wrap:anywhere}.emulator-editor,.emulator-machine,.emulator-history,.emulator-trace,.emulator-output{padding:15px}}

.live-run-wake-lock{display:flex;align-items:center;flex-wrap:wrap;gap:7px 10px;padding:11px 14px;margin:-10px 0 22px;border:1px solid rgba(184,219,210,.17);border-radius:10px;background:rgba(11,37,43,.64);color:var(--muted);font-size:11px}
.live-run-wake-lock strong{color:var(--ink);font-size:11px}
.live-run-wake-lock-dot{width:8px;height:8px;flex:none;border-radius:50%;background:#849b98}
.live-run-wake-lock-active{border-color:rgba(183,243,74,.28);background:rgba(183,243,74,.045)}
.live-run-wake-lock-active .live-run-wake-lock-dot{background:var(--mint);box-shadow:0 0 10px rgba(183,243,74,.5)}
.live-run-wake-lock-requesting .live-run-wake-lock-dot{background:#ffd166}
.live-run-wake-lock-hidden .live-run-wake-lock-dot,.live-run-wake-lock-unsupported .live-run-wake-lock-dot,.live-run-wake-lock-unavailable .live-run-wake-lock-dot{background:var(--danger)}


/* Version 3B execution trace: compact, selectable rows across the full page width. */
.emulator-trace .trace-key{font-size:11px}
.trace-key .pc-step-one{color:#f2f6f4}
.trace-key .pc-step-two{color:#8abaff}
.trace-key .pc-jump{color:#ffd166}
.trace-scroll{max-height:70vh;overflow:auto;border:1px solid #456166;border-radius:8px}
.emulator-trace .trace-table{width:100%;min-width:960px;border-collapse:collapse;text-align:left;white-space:nowrap}
.trace-table thead{position:sticky;top:0;z-index:1;background:#12353b;color:#c1d2ce}
.trace-table th,.trace-table td{padding:10px 12px;border-bottom:1px solid rgba(184,219,210,.12);font-size:11px}
.trace-table th{color:#b5cbc6;white-space:normal}
.trace-table th small{color:#91aaa5;font-size:9px;font-weight:400}
.trace-table td{color:#d2e0dc;font:11px/1.45 var(--mono)}
.trace-table .emulator-trace-row{display:table-row;width:auto;margin:0;padding:0;border:0;border-radius:0;background:transparent;text-align:initial;cursor:pointer;outline-offset:-2px}
.trace-table .emulator-trace-row:hover{background:#0d3036}
.trace-table .emulator-trace-row.selected{background:#123a3e;box-shadow:inset 3px 0 #71e5d3}
.trace-table .emulator-trace-row.cycle-tortoise{background:#102f40;box-shadow:inset 3px 0 #8abaff}
.trace-table .emulator-trace-row.cycle-hare{background:#29321d;box-shadow:inset 3px 0 #b7f34a}
.trace-table .emulator-trace-row.cycle-tortoise.cycle-hare{background:#26313a;box-shadow:inset 3px 0 #c5d9ff}
.trace-table .emulator-trace-row:focus-visible{outline:3px solid #71e5d3}
.trace-table .emulator-trace-row.cycle-match,.trace-table .emulator-trace-row.cycle-match:hover{background:#5a171b;box-shadow:inset 4px 0 #ff6b72}
.trace-table .emulator-trace-row.cycle-match.selected{background:#742026;box-shadow:inset 4px 0 #ff858a}
.cycle-watch{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px 0;padding:12px;border:1px solid #456166;border-radius:9px;background:#071c22}
.cycle-watch>div{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:#c4d5d1;font:11px/1.5 var(--mono)}
.cycle-watch>div strong{color:#f2f6f4}
.cycle-watch>p{grid-column:1/-1;margin:2px 0 0;color:#a6b8b5;font-size:11px}
.cycle-pointer,.cycle-marker{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;border-radius:5px;font:700 10px/1 var(--mono)}
.cycle-marker{min-width:16px;height:16px;padding:0 3px;vertical-align:middle}
.cycle-pointer.tortoise,.cycle-marker.tortoise{color:#c5d9ff;background:#24415a;border:1px solid #8abaff}
.cycle-pointer.hare,.cycle-marker.hare{color:#e5f6b8;background:#35451e;border:1px solid #b7f34a}
.cycle-detection{margin-top:18px;padding:18px;border:1px solid #ff6b72;border-radius:12px;background:#27171b;color:#f3d9da}
.cycle-detection h3{margin:0 0 8px;color:#ff858a}
.cycle-detection>p{margin:0 0 14px;color:#e1c4c6}
.cycle-states{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:12px}
.cycle-state{min-width:0;padding:12px;border:1px solid #a84349;border-radius:8px;background:#35191e}
.cycle-state h4{margin:0 0 8px;color:#ffb0b3;font-size:12px}
.cycle-state code,.cycle-state small{display:block;color:#f4e6e6;font:11px/1.6 var(--mono);overflow-wrap:anywhere}
.cycle-state small{margin-top:6px;color:#d8bfc1}
.cycle-equals{color:#ff858a;font-size:24px;font-weight:700}
.trace-table .trace-instruction{color:#f2f6f4;font-weight:700}
.trace-table .trace-operand{color:#b7f34a}
.trace-table .trace-unchanged,.trace-table .trace-before{color:#91aaa5}
.trace-table .trace-after{color:#f2f6f4;font-weight:700}
.trace-table .trace-output{color:#71e5d3;font-weight:600}
.trace-table .trace-memory{color:#a6b8b5}
.trace-table .trace-pc.advance-one{color:#f2f6f4;font-weight:700}
.trace-table .trace-pc.advance-two{color:#8abaff;font-weight:700}
.trace-table .trace-pc.pc-jump{color:#ffd166;font-weight:700}
.trace-table .trace-pc.pc-jump .trace-before{color:#91aaa5;font-weight:400}
.trace-window{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:12px;color:#a6b8b5;font:11px/1.5 var(--mono)}
.trace-window form{display:flex;align-items:center;gap:8px}
.trace-window input{width:96px;padding:7px 9px;border:1px solid var(--line);border-radius:7px;background:#061a1f;color:var(--ink);font:12px var(--mono)}
.trace-status{display:flex;justify-content:space-between;gap:16px;margin-top:12px;color:#a6b8b5;font:10px/1.5 var(--mono)}
@media(max-width:760px){.emulator-trace .trace-table{min-width:900px}.trace-table th,.trace-table td{padding:9px 10px}.trace-status{align-items:flex-start;flex-direction:column}.cycle-states{grid-template-columns:1fr}.cycle-equals{text-align:center;line-height:1}.cycle-watch{grid-template-columns:1fr}}

.mobile-dock{display:none}
.mobile-dock-link svg,.mobile-dock-live-icon svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.mobile-dock-live-icon{position:relative;display:grid;place-items:center}
.mobile-dock-live-icon.has-live-run::after{position:absolute;top:0;right:-3px;width:6px;height:6px;border:1px solid #071c22;border-radius:50%;background:var(--mint);content:""}
.mobile-more-panel{position:absolute;right:9px;bottom:calc(100% + 9px);z-index:3;width:min(310px,calc(100vw - 18px));max-height:min(70vh,560px);overflow:auto;padding:12px;border:1px solid var(--line);border-radius:14px;background:#09232a;box-shadow:0 18px 48px rgba(0,0,0,.42)}
.mobile-more-heading{margin:2px 7px 8px;color:var(--aqua);font:10px var(--mono);letter-spacing:.14em;text-transform:uppercase}
.mobile-more-link{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:43px;padding:10px;border:0;border-radius:8px;background:transparent;color:#c7d7d3;font-size:12px;text-align:left}
.mobile-more-link:hover,.mobile-more-link.active{background:rgba(183,243,74,.09);color:var(--mint)}
.mobile-more-signout{margin-top:7px;border-top:1px solid var(--line);border-radius:0 0 8px 8px;color:var(--muted)}
.mobile-more-signout:disabled{opacity:.55}
.mobile-dock-backdrop{position:fixed;inset:0;z-index:1;border:0;background:rgba(2,13,16,.42)}
@media(max-width:760px){
  .topbar{height:64px;min-height:64px;flex-wrap:nowrap;gap:12px;padding:0 18px}
  .topbar nav[aria-label="Main navigation"]{display:none}
  .account-nav{margin-left:auto}
  .account-nav .account-header-signout{display:none}
  .account-nav .account-header-action{padding:8px 10px;font-size:10px;white-space:nowrap}
  .site-shell{padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))}
  .mobile-dock{position:fixed;inset:auto 0 0;z-index:40;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:7px 8px calc(7px + env(safe-area-inset-bottom,0px));border-top:1px solid rgba(184,219,210,.18);background:rgba(7,28,34,.97);backdrop-filter:blur(16px)}
  .mobile-dock-link{position:relative;z-index:2;display:grid;place-items:center;align-content:center;gap:3px;min-width:0;min-height:48px;padding:3px 1px;border:0;border-radius:9px;background:transparent;color:var(--dim);font-size:10px;line-height:1.2;white-space:nowrap}
  .mobile-dock-link.active{color:var(--mint)}
  .mobile-dock-link:focus-visible,.mobile-more-link:focus-visible{outline:3px solid var(--aqua);outline-offset:1px}
  .mobile-dock-backdrop{display:block}
  .route-page{padding-bottom:48px}
}
@media(max-width:380px){.topbar{padding:0 12px}.brand{gap:8px;font-size:11px}.brand-mark{width:29px;height:29px}.account-nav .account-header-action{font-size:9px;padding:7px 8px}.mobile-dock-link{font-size:9px}}

/* Administrator area: two task-focused responsive screens. */
.admin-page{padding-top:54px;padding-bottom:90px;max-width:1220px}
.admin-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:30px}
.admin-heading h1{margin:0 0 10px;font-size:clamp(34px,5vw,54px);line-height:1.04;letter-spacing:-.06em}
.admin-heading>div>p:last-child{margin:0;color:var(--muted);font-size:13px}
.admin-role-badge{flex:0 0 auto;padding:7px 11px;border:1px solid rgba(183,243,74,.3);border-radius:20px;background:rgba(183,243,74,.08);color:var(--mint);font:10px var(--mono)}
.admin-tabs{display:flex;gap:8px;margin-bottom:24px;padding-bottom:12px;border-bottom:1px solid var(--line)}
.admin-tabs a{padding:9px 13px;border:1px solid transparent;border-radius:8px;color:var(--muted);font-size:12px}
.admin-tabs a.active{border-color:rgba(113,229,211,.25);background:rgba(113,229,211,.08);color:var(--aqua)}
.admin-campaign-select{display:flex;align-items:flex-end;justify-content:space-between;gap:22px;margin:0 0 16px;padding:17px 19px;border:1px solid var(--line);border-radius:12px;background:var(--surface)}
.admin-campaign-select .field{max-width:520px;flex:1}.admin-campaign-select>p{display:grid;gap:4px;margin:0;color:var(--aqua);text-align:right;text-transform:capitalize}.admin-campaign-select code,.admin-account-id code,.admin-account-row code{color:var(--dim);font:10px var(--mono);overflow-wrap:anywhere}
.admin-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:11px;margin-bottom:18px}
.admin-metric{display:grid;gap:3px;padding:15px 17px;border:1px solid var(--line);border-radius:10px;background:rgba(11,37,43,.72)}.admin-metric span,.admin-inline-meta span,.admin-current-values span{color:var(--dim);font:9px var(--mono);letter-spacing:.08em;text-transform:uppercase}.admin-metric strong{font-size:22px;letter-spacing:-.04em}.admin-metric small{color:var(--muted);font-size:10px}
.admin-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.admin-card{min-width:0;padding:20px;border:1px solid var(--line);border-radius:12px;background:linear-gradient(145deg,#0c282e,#0b2228)}.admin-card>.eyebrow{margin-bottom:8px}.admin-card h2{margin:0 0 9px;font-size:19px;letter-spacing:-.04em}.admin-card>p:not(.eyebrow){color:var(--muted);font-size:11px;line-height:1.65}
.admin-inline-meta,.admin-current-values{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;margin:12px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}.admin-inline-meta strong,.admin-current-values strong{font-size:11px;text-transform:capitalize}
.admin-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.admin-muted{color:var(--dim)!important;font-size:10px!important}
.health-list{display:grid;gap:9px;margin:15px 0}.health-list>div{display:grid;grid-template-columns:1fr auto;gap:3px 10px;padding-bottom:8px;border-bottom:1px solid rgba(184,219,210,.1);font-size:10px}.health-list>div span{color:var(--muted);text-transform:capitalize}.health-list>div strong{color:var(--aqua);text-transform:capitalize}.health-list>div small{grid-column:1/-1;color:var(--dim)}
.admin-coverage-item{margin:9px 0;border:1px solid rgba(184,219,210,.12);border-radius:9px;background:rgba(5,25,30,.38)}.admin-coverage-item summary{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;padding:12px;cursor:pointer;list-style:none}.admin-coverage-item summary::-webkit-details-marker{display:none}.admin-coverage-item summary:after{content:"＋";grid-column:2;grid-row:1/3;align-self:center;color:var(--aqua)}.admin-coverage-item[open] summary:after{content:"−"}.admin-coverage-item summary strong{font-size:11px}.admin-coverage-item summary span,.admin-coverage-item summary small{color:var(--dim);font:9px var(--mono);overflow-wrap:anywhere}.admin-coverage-item summary small{grid-column:1/-1}.admin-coverage-item>p{margin:0;padding:0 12px 10px;color:var(--muted);font-size:9px}.admin-coverage-families{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;padding:0 10px 10px}.admin-coverage-families>div{display:grid;gap:4px;min-width:0;padding:9px;border:1px solid rgba(184,219,210,.1);border-radius:7px;background:rgba(12,40,46,.5)}.admin-coverage-families span{color:var(--aqua);font:9px var(--mono);text-transform:uppercase}.admin-coverage-families strong{font-size:10px}.admin-coverage-families small{color:var(--dim);font-size:9px}.admin-coverage-families code{color:var(--muted);font:8px/1.4 var(--mono);overflow-wrap:anywhere}.admin-coverage-families .button{justify-self:start;min-height:30px;padding:5px 8px;font-size:9px}
.admin-danger-zone{margin-top:17px;border-color:rgba(255,151,127,.32);background:linear-gradient(145deg,rgba(74,42,39,.22),#0b2228)}.admin-danger-zone>.eyebrow{color:var(--danger)}.admin-danger-zone .field{margin:12px 0}.reset-preview{margin-top:17px;padding:16px;border:1px solid rgba(255,151,127,.3);border-radius:9px;background:rgba(6,26,31,.78)}.reset-preview h3{margin:0 0 8px;font-size:14px}.reset-preview p{color:var(--muted);font-size:10px}.reset-preview ul{padding:0;list-style:none}.reset-preview li{display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--line);font-size:10px}.reset-preview pre{max-height:200px;overflow:auto;white-space:pre-wrap;color:var(--muted);font:10px/1.6 var(--mono)}
.admin-feedback{position:sticky;bottom:12px;z-index:3;margin-top:14px;padding:12px 15px;border:1px solid rgba(113,229,211,.3);border-radius:9px;background:#0c3035;color:var(--aqua);font-size:11px}.admin-feedback.error{border-color:rgba(255,151,127,.4);background:#321f1d;color:var(--danger)}
.admin-review-summary{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:16px;padding:19px;border:1px solid var(--line);border-radius:12px;background:var(--surface)}.admin-review-summary h2{margin:0 0 6px;font-size:19px}.admin-review-summary p:not(.eyebrow){max-width:680px;margin:0;color:var(--muted);font-size:11px}.review-stat{display:grid;justify-items:center;min-width:105px;padding:10px;border-left:1px solid var(--line)}.review-stat strong{font-size:27px;color:var(--mint)}.review-stat span{color:var(--dim);font-size:9px}
.admin-review-layout{display:grid;grid-template-columns:minmax(250px,.7fr) minmax(0,1.3fr);align-items:start;gap:14px}.admin-account-list .field{margin-bottom:12px}.admin-account-rows{display:grid;gap:5px;max-height:540px;overflow:auto;margin-top:13px}.admin-account-row{display:grid;grid-template-columns:40px minmax(0,1fr);align-items:center;gap:3px 10px;width:100%;padding:10px;border:1px solid transparent;border-radius:8px;background:rgba(5,25,30,.5);color:var(--ink);text-align:left}.admin-account-row:hover,.admin-account-row.selected{border-color:rgba(113,229,211,.3);background:rgba(113,229,211,.08)}.admin-account-avatar{display:block;grid-column:1;grid-row:1;width:40px;height:40px;overflow:hidden;border:1px solid rgba(184,219,210,.2);border-radius:50%;background:#15383c;object-fit:cover}.admin-account-avatar-fallback{display:grid;place-items:center;color:var(--mint);font:10px var(--mono)}.admin-account-row-copy{display:grid;grid-column:2;grid-row:1;min-width:0;gap:3px}.admin-account-row-copy strong{overflow:hidden;font-size:11px;text-overflow:ellipsis;white-space:nowrap}.admin-account-row-copy span{color:var(--aqua);font-size:9px;text-transform:capitalize}.admin-account-row-copy code{display:block;overflow:hidden;color:var(--dim);font:8px var(--mono);text-overflow:ellipsis;white-space:nowrap}
.admin-account-detail{min-height:310px}.admin-account-id{color:var(--dim);font-size:10px}.admin-detail-sections{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px;margin:16px 0}.admin-detail-sections>section{padding:14px;border:1px solid var(--line);border-radius:9px;background:rgba(5,25,30,.4)}.admin-detail-sections h3{margin:0 0 7px;font-size:13px}.admin-detail-sections p{color:var(--muted);font-size:10px;line-height:1.6}.admin-detail-empty{display:grid;align-content:center;min-height:260px}.admin-detail-empty h2{font-size:22px}.admin-detail-empty p:last-child{max-width:450px;color:var(--muted);font-size:11px}.capability-fieldset{display:grid;gap:6px;margin:13px 0 0;padding:10px;border:1px solid var(--line);border-radius:8px}.capability-fieldset legend{padding:0 5px;color:var(--dim);font-size:9px}.capability-fieldset label{display:flex;align-items:flex-start;gap:8px;color:var(--muted);font-size:9px}.capability-fieldset input{accent-color:var(--mint)}
.admin-detail-sections>.admin-audit-panel{grid-column:1/-1;min-width:0;padding:0;overflow:hidden;background:linear-gradient(145deg,rgba(13,43,48,.86),rgba(5,25,30,.68))}.admin-audit-heading{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:17px 18px;border-bottom:1px solid var(--line)}.admin-audit-heading .eyebrow{margin:0 0 5px;color:var(--aqua);font:9px var(--mono);letter-spacing:.13em}.admin-audit-heading h3{margin:0;font-size:15px}.admin-audit-heading>div>p:last-child{margin:4px 0 0;color:var(--dim);font-size:10px}.admin-audit-count{flex:none;padding:6px 9px;border:1px solid rgba(113,229,211,.2);border-radius:20px;background:rgba(113,229,211,.06);color:var(--aqua);font:9px var(--mono)}.admin-audit-list{display:grid;max-height:480px;overflow:auto;overscroll-behavior:contain;margin:0;padding:0 18px;list-style:none;scrollbar-color:#42666a transparent;scrollbar-width:thin}.admin-audit-entry{display:grid;grid-template-columns:42px minmax(0,1fr);align-items:start;gap:11px;padding:14px 0;border-bottom:1px solid rgba(184,219,210,.1)}.admin-audit-entry:last-child{border-bottom:0}.admin-audit-avatar{display:block;width:42px;height:42px;overflow:hidden;border:1px solid rgba(113,229,211,.24);border-radius:50%;background:#15383c;object-fit:cover}.admin-audit-avatar-fallback{display:grid;place-items:center;color:var(--mint);font:600 13px var(--mono)}.admin-audit-copy{min-width:0}.admin-audit-topline{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.admin-audit-topline strong{color:var(--ink);font-size:11px;line-height:1.45}.admin-audit-topline time{flex:none;color:var(--dim);font:9px var(--mono);text-align:right}.admin-audit-copy p{margin:3px 0 0}.admin-audit-copy .admin-audit-actor{color:var(--dim);font-size:9px}.admin-audit-actor span{color:var(--aqua);font-weight:600;overflow-wrap:anywhere}.admin-audit-copy .admin-audit-change{color:var(--mint);font:9px var(--mono);text-transform:capitalize}.admin-audit-copy .admin-audit-reason{margin-top:6px;color:var(--muted);font-size:10px;line-height:1.55;overflow-wrap:anywhere}.admin-audit-technical{margin-top:6px;color:var(--dim);font-size:9px}.admin-audit-technical summary{width:max-content;cursor:pointer}.admin-audit-technical code{display:block;margin-top:5px;color:var(--dim);font:8px/1.5 var(--mono);overflow-wrap:anywhere}
@media(max-width:760px){.admin-page{padding-top:32px}.admin-heading{flex-direction:column}.admin-tabs{display:grid;grid-template-columns:1fr 1fr}.admin-tabs a{text-align:center;padding:10px 5px}.admin-campaign-select{align-items:stretch;flex-direction:column}.admin-campaign-select>p{text-align:left}.admin-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.admin-grid,.admin-review-layout{grid-template-columns:1fr}.admin-review-summary{align-items:flex-start}.admin-detail-sections{grid-template-columns:1fr}.admin-account-rows{max-height:240px}.admin-feedback{position:static}}
@media(max-width:520px){.admin-coverage-families{grid-template-columns:1fr}.admin-coverage-item summary{grid-template-columns:minmax(0,1fr)}.admin-coverage-item summary:after{grid-column:1;grid-row:auto}.admin-coverage-item summary span{grid-row:2}}
@media(max-width:520px){.admin-audit-heading{align-items:flex-start;padding:14px}.admin-audit-list{max-height:420px;padding:0 14px}.admin-audit-entry{grid-template-columns:36px minmax(0,1fr);gap:9px}.admin-audit-avatar{width:36px;height:36px}.admin-audit-topline{align-items:flex-start;flex-direction:column;gap:2px}.admin-audit-topline time{text-align:left}}
@media(max-width:380px){.admin-metric{padding:12px}.admin-metric strong{font-size:18px}.admin-review-summary{flex-direction:column}.review-stat{justify-items:start;width:100%;border-left:0;border-top:1px solid var(--line)}}
.leaderboard-contributor{display:flex;align-items:center;gap:9px;min-width:200px}
.robohash-avatar{width:38px;height:38px;flex:none;border:1px solid rgba(184,219,210,.2);border-radius:9px;background:#102f35;object-fit:cover}
.uncredited-label{padding:3px 6px;border:1px solid rgba(255,209,102,.25);border-radius:5px;color:#ffd166;font:9px var(--mono);white-space:nowrap}
.public-winner-row{display:flex;align-items:center;gap:8px;margin:8px 0}
.meshvatar-avatar{display:block;aspect-ratio:1/1;object-fit:cover;border-radius:25%;}
.account-avatar.meshvatar-avatar,.contributor-menu-avatar.meshvatar-avatar{border-radius:25%;}
.admin-account-avatar.meshvatar-avatar,.admin-audit-avatar.meshvatar-avatar{border-radius:25%;}
.winner-contributor .meshvatar-avatar{border-radius:25%;}
.public-winner-row .text-link{text-align:left}
.topbar.account-menu-open{position:relative;z-index:60;backdrop-filter:none;-webkit-backdrop-filter:none}
.account-nav{position:relative}
.account-menu-trigger{display:flex;align-items:center;gap:9px;min-height:44px;padding:4px 9px 4px 4px;border:1px solid transparent;border-radius:13px;background:transparent;color:var(--ink);text-align:left}
.account-menu-trigger:hover,.account-menu-trigger[aria-expanded=true]{border-color:#52736b;background:#102f33}
.account-menu-trigger:focus-visible,.contributor-menu button:focus-visible,.contributor-menu a:focus-visible{outline:3px solid var(--aqua);outline-offset:2px}
.account-avatar{display:block;width:36px;height:36px;flex:none;border:1px solid rgba(184,219,210,.35);border-radius:50%;background:#15383c;object-fit:cover}
.account-avatar-fallback{display:grid;place-items:center;color:var(--mint);font:700 10px var(--mono)}
.account-trigger-copy{display:grid;gap:1px;line-height:1.2}
.account-trigger-copy strong{max-width:150px;overflow:hidden;font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.account-trigger-copy small{color:var(--muted);font-size:9px}
.account-trigger-chevron{color:var(--dim);font-size:12px}
.contributor-menu-backdrop{position:fixed;inset:0;z-index:1;border:0;background:transparent}
.contributor-menu{position:absolute;top:calc(100% + 9px);right:0;z-index:2;width:min(326px,calc(100vw - 24px));padding:12px;border:1px solid #315158;border-radius:15px;background:#0b2329;box-shadow:0 18px 48px rgba(0,0,0,.48);animation:contributor-menu-in .14s ease-out}
@keyframes contributor-menu-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}
.contributor-menu-close{display:none}
.contributor-menu-profile{display:flex;align-items:center;gap:12px;padding:4px 4px 13px;border-bottom:1px solid var(--line)}
.contributor-menu-avatar{display:block;width:52px;height:52px;flex:none;border:1px solid rgba(184,219,210,.3);border-radius:50%;background:#15383c;object-fit:cover}
.contributor-menu-identity{display:grid;min-width:0;gap:3px}
.contributor-menu-identity strong{font-size:12px}
.contributor-menu-identity span{overflow:hidden;color:#d4e2de;font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.contributor-menu-identity small{color:#a6b8b5;font-size:9px}
.contributor-menu-stats{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:12px 1px 8px}
.contributor-menu-stats>div{min-width:0;padding:9px;border:1px solid #28464b;border-radius:9px;background:#0b2227}
.contributor-menu-stats strong{display:block;overflow:hidden;color:var(--mint);font:600 13px var(--mono);text-overflow:ellipsis;white-space:nowrap}
.contributor-menu-stats span{display:block;margin-top:4px;color:var(--muted);font-size:8px;line-height:1.35}
.contributor-menu-note{margin:0;padding:0 3px 9px;color:var(--dim);font-size:9px}
.contributor-menu-actions{display:grid;gap:3px;padding-top:5px}
.contributor-menu-link{display:flex;align-items:center;gap:10px;width:100%;min-height:39px;padding:8px 9px;border:0;border-radius:8px;background:transparent;color:#d5e2df;font-size:10px;text-align:left}
.contributor-menu-link:hover{background:#17363b;color:var(--ink)}
.contributor-menu-glyph{display:grid;place-items:center;width:21px;height:21px;border-radius:6px;background:#18353a;color:var(--aqua);font-size:11px}
.contributor-menu-arrow{margin-left:auto;color:var(--dim);font-size:15px}
.contributor-menu-signout{margin-top:3px;border-top:1px solid var(--line);border-radius:0 0 8px 8px;color:#ffc2b6}
.contributor-menu-signout:disabled{opacity:.55;cursor:wait}
.contributor-menu-footnote{margin:8px 4px 1px;color:var(--dim);font-size:8px;line-height:1.4}
.contributor-menu-error{margin:3px 4px;color:var(--danger);font-size:9px}
@media(max-width:760px){
  .account-nav{min-width:0}
  .account-menu-trigger{width:42px;height:42px;min-height:42px;justify-content:center;padding:2px;border:1px solid rgba(184,219,210,.22);border-radius:50%;background:#0b252b}
  .account-menu-trigger .account-avatar{width:36px;height:36px}
  .account-trigger-copy,.account-trigger-chevron{display:none}
  .contributor-menu-backdrop{background:rgba(2,13,16,.56)}
  .contributor-menu{position:fixed;top:auto;right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));left:10px;width:auto;max-height:min(76vh,600px);max-height:min(76dvh,600px);overflow:auto;overscroll-behavior:contain;padding:15px;border-radius:18px;box-shadow:0 0 0 100vmax rgba(2,13,16,.18),0 18px 54px rgba(0,0,0,.58);animation:contributor-sheet-in .18s ease-out}
  @keyframes contributor-sheet-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
  .contributor-menu-close{position:absolute;top:11px;right:11px;display:grid;place-items:center;width:32px;height:32px;border:1px solid var(--line);border-radius:50%;background:#10282d;color:var(--muted);font-size:20px;line-height:1}
  .contributor-menu-profile{padding:4px 43px 14px 3px}
  .contributor-menu-avatar{width:56px;height:56px}
  .contributor-menu-stats{gap:9px;padding-top:14px}
  .contributor-menu-stats>div{padding:11px}
  .contributor-menu-stats strong{font-size:15px}
  .contributor-menu-link{min-height:45px;padding:10px}
}
@media(prefers-reduced-motion:reduce){.contributor-menu{animation:none}}
.account-alias-settings{grid-column:1/-1;align-items:stretch;flex-direction:column}
.account-alias-settings h3{margin:0 0 6px;font-size:16px}
.alias-settings-copy>p:last-child,.alias-settings-help{color:var(--muted);font-size:10px}
.alias-settings-form{display:grid;grid-template-columns:minmax(220px,1fr) auto;align-items:end;gap:12px 18px}
.alias-settings-form .field{display:flex;flex-direction:column;gap:6px;margin:0;color:var(--muted);font-size:10px}
.alias-settings-form input[type=text]{width:100%;min-height:42px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:#071c22;color:var(--ink)}
.alias-settings-help{grid-column:1/-1;margin:-6px 0 0}
.alias-opt-in{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:10px}
.alias-opt-in input{accent-color:var(--mint)}
.alias-settings-form .button{grid-column:2;grid-row:1}
.alias-settings-error,.alias-settings-notice{grid-column:1/-1;margin:0;color:var(--danger);font-size:11px}
.alias-settings-notice{color:var(--aqua)}
@media(max-width:760px){.account-alias-settings{grid-column:auto}.alias-settings-form{grid-template-columns:1fr}.alias-settings-form .button{grid-column:1;grid-row:auto}.alias-settings-help,.alias-settings-error,.alias-settings-notice{grid-column:1}}

/* Responsive site header: phone dock, tablet navigation row, desktop single row. */
@media (min-width:768px) and (max-width:1119px){
  .topbar{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:56px 42px;align-content:center;gap:0;height:auto;min-height:104px;padding:0 20px 6px}
  .topbar>.brand{grid-column:1;grid-row:1}
  .topbar nav[aria-label="Main navigation"]{grid-column:1/-1;grid-row:2;display:flex;justify-content:flex-start;gap:6px;width:100%;min-width:0;overflow-x:auto;flex-wrap:nowrap;padding:0 0 2px;white-space:nowrap;scrollbar-width:thin;scrollbar-color:#345b60 transparent}
  .topbar nav[aria-label="Main navigation"] a{flex:none;padding:8px 9px;font-size:10px;white-space:nowrap}
  .account-nav{grid-column:2;grid-row:1;min-width:0;margin-left:0}
  .mobile-dock{display:none}
}
@media (min-width:1120px){
  .topbar{gap:16px;padding-right:clamp(20px,3vw,48px);padding-left:clamp(20px,3vw,48px)}
  .topbar nav[aria-label="Main navigation"]{flex:1;justify-content:center;gap:clamp(3px,.5vw,8px);min-width:0;flex-wrap:nowrap;font-size:11px}
  .topbar nav[aria-label="Main navigation"] a{padding:6px 2px;font-size:11px;white-space:nowrap}
  .account-nav{flex:none}
}
@media (max-width:767px){
  .topbar{display:flex;height:64px;min-height:64px;flex-wrap:nowrap;gap:12px;padding:0 18px}
  .topbar nav[aria-label="Main navigation"]{display:none}
  .account-nav{min-width:0;margin-left:auto}
  .account-nav .account-header-action{padding:8px 10px;font-size:10px;white-space:nowrap}
  .site-shell{padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))}
  .mobile-dock{position:fixed;inset:auto 0 0;z-index:40;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:7px 8px calc(7px + env(safe-area-inset-bottom,0px));border-top:1px solid rgba(184,219,210,.18);background:rgba(7,28,34,.97);backdrop-filter:blur(16px)}
  .mobile-dock-link{position:relative;z-index:2;display:grid;place-items:center;align-content:center;gap:3px;min-width:0;min-height:48px;padding:3px 1px;border:0;border-radius:9px;background:transparent;color:var(--dim);font-size:10px;line-height:1.2;white-space:nowrap}
  .mobile-dock-link.active{color:var(--mint)}
  .mobile-dock-backdrop{display:block}
  .account-menu-trigger{width:42px;height:42px;min-height:42px;justify-content:center;padding:2px;border:1px solid rgba(184,219,210,.22);border-radius:50%;background:#0b252b}
  .account-menu-trigger .account-avatar{width:36px;height:36px}
  .account-trigger-copy,.account-trigger-chevron{display:none}
  .contributor-menu-backdrop{background:rgba(2,13,16,.56)}
  .contributor-menu{position:fixed;top:auto;right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));left:10px;width:auto;max-height:min(76vh,600px);overflow:auto;padding:15px;border-radius:18px;box-shadow:0 0 0 100vmax rgba(2,13,16,.18),0 18px 54px rgba(0,0,0,.58);animation:contributor-sheet-in .18s ease-out}
  .contributor-menu-close{position:absolute;top:11px;right:11px;display:grid;place-items:center;width:32px;height:32px;border:1px solid var(--line);border-radius:50%;background:#10282d;color:var(--muted);font-size:20px;line-height:1}
}
@media (max-width:380px){.topbar{padding-right:12px;padding-left:12px}.brand{gap:8px;font-size:11px}.brand-mark{width:29px;height:29px}.account-nav .account-header-action{font-size:9px;padding:7px 8px}}
.live-progress-card{margin:22px 0;padding:clamp(18px,3vw,28px);border:1px solid rgba(110,225,207,.24);border-radius:18px;background:linear-gradient(145deg,rgba(13,49,54,.92),rgba(7,30,35,.82));box-shadow:inset 0 1px rgba(255,255,255,.025)}
.live-progress-top{display:flex;justify-content:space-between;align-items:flex-start;gap:18px}.live-progress-top h3{margin:0;font-size:clamp(21px,3vw,28px)}.live-progress-top p:not(.eyebrow){margin:8px 0 0;color:var(--muted);line-height:1.55}.live-progress-top .eyebrow{margin:0 0 9px;color:var(--mint)}
.live-progress-badge{display:inline-flex;align-items:center;gap:8px;flex:none;padding:8px 12px;border:1px solid rgba(166,242,71,.3);border-radius:999px;background:rgba(166,242,71,.08);color:var(--mint);font-size:13px;font-weight:700}.live-progress-badge i{width:8px;height:8px;border-radius:50%;background:currentColor;box-shadow:0 0 12px currentColor}.live-progress-badge.waiting{border-color:rgba(118,215,203,.22);background:rgba(118,215,203,.06);color:var(--mint)}.live-progress-badge.paused,.live-progress-badge.sending{border-color:rgba(244,184,91,.28);background:rgba(244,184,91,.08);color:#f4c36e}
.live-range-identity{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-top:22px;padding:clamp(16px,2.5vw,24px);border:1px solid rgba(118,215,203,.22);border-radius:14px;background:linear-gradient(110deg,rgba(19,69,72,.66),rgba(6,28,33,.48))}.live-prefix-block{display:flex;flex-direction:column;gap:6px;min-width:0}.live-prefix-block .eyebrow{margin:0;color:var(--aqua);font-size:10px;letter-spacing:.14em}.live-prefix-block code{color:var(--mint);font:700 clamp(34px,7vw,58px)/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.13em;text-shadow:0 0 22px rgba(166,242,71,.18)}.live-prefix-block small{color:var(--muted);font-size:12px;line-height:1.4}.live-compute-method{display:inline-flex;align-items:center;gap:7px;align-self:flex-start;margin-top:5px;padding:7px 10px;border:1px solid rgba(118,215,203,.22);border-radius:999px;background:rgba(4,24,29,.5);color:var(--aqua);font-size:12px;font-weight:650}.live-compute-method i{width:7px;height:7px;border-radius:50%;background:var(--mint);box-shadow:0 0 10px rgba(166,242,71,.5)}.live-allocation-block{display:grid;grid-template-columns:repeat(2,minmax(105px,1fr));gap:10px;flex:none}.live-allocation-block>div{display:flex;flex-direction:column;gap:4px;min-width:105px;padding:12px 14px;border:1px solid rgba(184,219,210,.12);border-radius:10px;background:rgba(3,21,25,.45)}.live-allocation-block strong{color:var(--white);font-size:clamp(21px,3vw,28px);font-variant-numeric:tabular-nums}.live-allocation-block span{color:var(--dim);font-size:11px}
.live-range-count{display:flex;align-items:baseline;gap:14px;margin-top:28px}.live-range-count strong{color:var(--mint);font-size:clamp(30px,5vw,44px);font-variant-numeric:tabular-nums;letter-spacing:-.04em}.live-range-count span{color:var(--muted);font-size:14px;font-variant-numeric:tabular-nums}.live-range-meter{height:10px;margin-top:10px;overflow:hidden;border:1px solid rgba(184,219,210,.13);border-radius:999px;background:#071d21}.live-range-meter i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,#76d7cb,var(--mint));box-shadow:0 0 18px rgba(166,242,71,.24);transition:width .5s ease}
.live-estimate-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:20px}.live-estimate,.live-rate{display:flex;flex-direction:column;gap:7px;min-width:0;padding:15px 17px;border:1px solid rgba(184,219,210,.13);border-radius:12px;background:rgba(4,23,27,.38)}.live-estimate .eyebrow,.live-rate .eyebrow{color:var(--dim);font-size:10px;letter-spacing:.12em}.live-estimate strong,.live-rate strong{font-size:clamp(20px,3vw,26px);font-variant-numeric:tabular-nums}.live-estimate small,.live-rate small{color:var(--dim);font-size:12px;line-height:1.45}
.live-estimate-meta{display:flex;flex-wrap:wrap;gap:18px;margin-top:5px;padding-top:10px;border-top:1px solid rgba(184,219,210,.1)}.live-estimate-meta>span{display:flex;flex-direction:column;gap:3px;min-width:0}.live-estimate-meta small{color:var(--dim);font-size:10px;letter-spacing:.06em;text-transform:uppercase}.live-estimate-meta strong{color:var(--muted);font-size:13px;line-height:1.4;overflow-wrap:anywhere}
.live-graph-heading{display:flex;align-items:end;justify-content:space-between;gap:12px;margin-top:25px}.live-graph-heading h4{margin:0;font-size:15px}.live-graph-heading p{margin:5px 0 0;color:var(--dim);font-size:12px}.live-graph-heading>span{color:var(--dim);font-size:11px;white-space:nowrap}.live-progress-graph{position:relative;height:145px;margin-top:12px;border:1px solid rgba(184,219,210,.11);border-radius:12px;background:rgba(4,22,26,.44)}.live-progress-graph svg{display:block;width:100%;height:100%;overflow:visible}.graph-grid{fill:none;stroke:rgba(184,219,210,.11);stroke-width:1;stroke-dasharray:3 5}.graph-line{fill:none;stroke:var(--mint);stroke-width:3;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 5px rgba(166,242,71,.28))}.graph-point{fill:var(--mint);stroke:#0a252a;stroke-width:3}.graph-empty{position:absolute;inset:0;display:grid;place-items:center;padding:15px;color:var(--dim);font-size:12px;text-align:center}.live-graph-axis{display:flex;justify-content:space-between;margin-top:7px;color:var(--dim);font-size:10px}.live-progress-foot{display:flex;justify-content:space-between;gap:15px;margin-top:17px;padding-top:13px;border-top:1px solid rgba(184,219,210,.1);color:var(--dim);font-size:11px;line-height:1.45}.live-progress-foot span:last-child{text-align:right;white-space:nowrap}.run-technical-details{margin-top:14px;border-top:1px solid rgba(184,219,210,.12);padding-top:12px}.run-technical-details summary{color:var(--dim);cursor:pointer;font-size:12px}.run-technical-details[open] .run-output{margin-top:12px}
@media(max-width:620px){.live-progress-top{flex-direction:column}.live-progress-badge{align-self:flex-start}.live-range-identity{align-items:stretch;flex-direction:column}.live-prefix-block code{font-size:clamp(32px,11vw,48px)}.live-allocation-block{grid-template-columns:repeat(2,minmax(0,1fr))}.live-allocation-block>div{min-width:0}.live-estimate-grid{grid-template-columns:1fr}.live-progress-foot{flex-direction:column}.live-progress-foot span:last-child{text-align:left}.live-range-count{align-items:flex-start;flex-direction:column;gap:2px}.live-progress-graph{height:125px}}
 .current-winners{margin:0 0 34px;padding:clamp(18px,3vw,28px);border:1px solid rgba(113,229,211,.2);border-radius:16px;background:linear-gradient(135deg,rgba(13,48,53,.94),rgba(8,30,35,.9))}
.current-winners-heading{display:flex;justify-content:space-between;align-items:flex-end;gap:18px;margin-bottom:21px}.current-winners-heading .eyebrow{margin:0 0 7px;color:var(--mint)}.current-winners-heading h3{margin:0;font-size:clamp(20px,2.6vw,27px);letter-spacing:-.04em}.current-winners-heading p:not(.eyebrow){margin:5px 0 0;color:var(--muted);font-size:12px}.current-winners-count{flex:none;padding:7px 10px;border:1px solid var(--line);border-radius:999px;color:var(--aqua);font:11px var(--mono)}
.winner-length-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.winner-length-card{min-width:0;padding:16px 17px;border:1px solid rgba(184,219,210,.12);border-radius:12px;background:rgba(4,23,27,.48)}.winner-length-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:12px;border-bottom:1px solid rgba(184,219,210,.1)}.winner-length-summary{display:grid;gap:5px}.winner-length-heading h4{display:flex;align-items:baseline;gap:7px;margin:0;color:var(--mint);font:500 24px var(--mono)}.winner-length-heading h4 span{color:var(--dim);font:10px var(--mono);text-transform:uppercase;letter-spacing:.08em}.winner-length-heading>span{color:var(--dim);font-size:10px}.winner-output-score{color:var(--muted);font-size:10px}.winner-output-score strong{color:var(--aqua);font:600 11px var(--mono)}.winner-program-list{display:grid;gap:1px;margin:0;padding:0;list-style:none}.winner-program{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid rgba(184,219,210,.07)}.winner-program:last-child{border-bottom:0;padding-bottom:0}.winner-program-link{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px;min-width:0}.winner-program-details{display:block;min-width:0}.winner-program-link code{display:block;overflow-wrap:anywhere;color:#f0f7f4;font:600 15px/1.45 var(--mono);letter-spacing:.08em;white-space:normal}.winner-run-label{flex:none;color:var(--aqua);font-size:10px}.winner-program-link:hover .winner-run-label,.winner-program-link:hover code{color:var(--mint)}.winner-contributors{display:flex;flex-direction:column;align-items:flex-end;gap:4px;min-width:150px}.winner-contributor{display:flex;align-items:center;gap:7px;max-width:160px;color:#bfd0cc;font-size:10px;white-space:nowrap}.winner-contributor .robohash-avatar{width:25px;height:25px;flex:none;border-radius:50%}.winner-contributor>span{overflow:hidden;text-overflow:ellipsis}.winner-contributor .uncredited-label{flex:none}.winner-no-contributor{color:var(--dim);font-size:10px;text-align:right}.winner-more-ties{margin:10px 0 0;color:var(--muted);font-size:12px}.current-winners-empty{display:grid;min-height:95px;place-items:center;margin:0;border:1px dashed rgba(184,219,210,.16);border-radius:10px;color:var(--muted);font-size:12px}
@media(max-width:760px){.current-winners-heading{align-items:flex-start;flex-direction:column}.winner-length-list{grid-template-columns:1fr}.winner-program{grid-template-columns:minmax(0,1fr);gap:7px}.winner-contributors{align-items:flex-start;min-width:0}.winner-contributor{max-width:100%}.winner-contributor .robohash-avatar{width:22px;height:22px}.winner-no-contributor{text-align:left}}
/* Contributor profiles (Proposal 045). */
.contributor-profile-link{color:inherit;text-decoration:none;border-radius:9px}
.contributor-profile-link:hover span:not(.uncredited-label),.contributor-profile-link:focus-visible span:not(.uncredited-label){color:var(--mint);text-decoration:underline;text-underline-offset:3px}
.contributor-profile-link:focus-visible{outline:2px solid var(--aqua);outline-offset:2px}
.contributor-profile-page{--profile-amber:#f2c66d;padding-top:30px;padding-bottom:60px}
.profile-crumb{margin:0 0 16px;color:var(--dim);font-size:11px}.profile-crumb a{color:var(--aqua);text-decoration:none}.profile-crumb a:hover{text-decoration:underline}
.profile-avatar{display:block;flex:none;width:88px;height:88px;border:1px solid rgba(184,219,210,.28);border-radius:30%;background:#102f35;object-fit:cover}
.profile-avatar-large{width:120px;height:120px;margin:0 auto 18px}
.profile-banner{display:flex;gap:10px;align-items:flex-start;margin:0 0 16px;padding:12px 14px;border:1px solid rgba(183,243,74,.36);border-radius:10px;background:rgba(183,243,74,.07);color:#e6f5c9;font-size:12px}
.profile-banner p{margin:0}.profile-banner strong{color:var(--mint)}.profile-banner a{color:var(--mint)}
.profile-banner-glyph{display:grid;place-items:center;flex:none;width:22px;height:22px;border-radius:7px;background:rgba(183,243,74,.16);color:var(--mint)}
.profile-identity{display:flex;align-items:center;gap:18px;margin-bottom:18px}
.profile-identity-copy{min-width:0}
.profile-identity h1{margin:0;font-size:clamp(24px,4vw,32px);line-height:1.1;letter-spacing:-.04em;overflow-wrap:anywhere}
.profile-identity h1.profile-unnamed{color:var(--muted);font-style:italic;font-weight:600}
.profile-since{margin:6px 0 0;color:var(--muted);font-size:12px}
.profile-recency{display:inline-flex;align-items:center;gap:7px;padding:3px 10px;border:1px solid rgba(113,229,211,.36);border-radius:99px;color:var(--aqua);font-size:11px;white-space:nowrap}
.profile-recency i{width:7px;height:7px;border-radius:50%;background:var(--aqua);box-shadow:0 0 0 3px rgba(113,229,211,.14)}
.profile-you{color:var(--mint)}
.profile-tools{margin-left:auto}
.profile-tool{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;text-decoration:none}
.profile-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px}
.profile-stat,.profile-section{padding:15px 16px;border:1px solid rgba(184,219,210,.12);border-radius:12px;background:rgba(11,37,43,.72)}
.profile-stat-label{margin:0 0 6px;color:var(--dim);font:500 10px var(--mono);letter-spacing:.12em;text-transform:uppercase}
.profile-stat-value{margin:0;color:var(--mint);font:500 24px/1.1 var(--mono);letter-spacing:-.02em}
.profile-stat-value small{color:var(--muted);font:12px Manrope,ui-sans-serif,system-ui,sans-serif;letter-spacing:0}
.profile-stat-detail{margin:6px 0 0;color:var(--muted);font-size:11px}.profile-stat-detail strong{color:var(--ink);font-weight:600}
.profile-section{margin-top:12px}
.profile-section-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.profile-section-head h2{margin:0;font-size:15px;letter-spacing:-.02em}.profile-section-head h2 small{color:var(--dim);font-size:12px;font-weight:400}
.profile-section-head p{margin:0;color:var(--dim);font-size:11px}
.profile-status-bar{display:flex;gap:2px;height:14px;overflow:hidden;border-radius:7px;background:rgba(4,23,27,.7)}
.profile-status-bar span{display:block;min-width:4px}
.profile-status-validated{background:var(--mint)}
.profile-status-checking{background:repeating-linear-gradient(45deg,var(--aqua) 0 3px,#4fb1a3 3px 5px)}
.profile-status-review{background:repeating-linear-gradient(-45deg,var(--profile-amber) 0 3px,#c49a45 3px 5px)}
.profile-status-rejected{background:repeating-linear-gradient(0deg,var(--danger) 0 3px,#c9766a 3px 5px)}
.profile-status-legend{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:12px 0 0;padding:0;list-style:none}
.profile-status-legend li{display:flex;align-items:flex-start;gap:9px;padding:9px;border:1px solid rgba(184,219,210,.1);border-radius:9px;background:rgba(4,23,27,.42)}
.profile-swatch{flex:none;width:12px;height:12px;margin-top:3px;border-radius:3px}
.profile-status-legend strong{display:block;font:500 15px var(--mono)}.profile-status-legend small{color:var(--muted);font-size:11px}
.profile-note,.profile-empty-note{margin:10px 0 0;color:var(--dim);font-size:11px}.profile-note strong{color:var(--muted)}
.profile-segmented{display:flex;gap:3px;padding:3px;border:1px solid var(--line);border-radius:8px;background:rgba(4,23,27,.6)}
.profile-segmented button{padding:4px 10px;border:0;border-radius:6px;background:transparent;color:var(--muted);font:inherit;font-size:11px;cursor:pointer}
.profile-segmented button[aria-pressed=true]{background:rgba(183,243,74,.12);color:var(--mint)}
.profile-segmented button:focus-visible{outline:2px solid var(--aqua);outline-offset:1px}
.profile-chart{position:relative;display:flex;align-items:flex-end;gap:3px;height:120px;padding-left:34px;border-bottom:1px solid var(--line)}
.profile-chart-max{position:absolute;top:-4px;left:0;color:var(--dim);font:9px var(--mono)}
.profile-chart-bar{flex:1;min-height:2px;border-radius:3px 3px 0 0;background:linear-gradient(180deg,var(--mint),#8fbf43)}
.profile-chart-ranges .profile-chart-bar{background:linear-gradient(180deg,var(--aqua),#45a597)}
.profile-chart-bar.is-zero{background:rgba(184,219,210,.12)}
.profile-chart-axis{display:flex;justify-content:space-between;padding:6px 0 0 34px;color:var(--dim);font:9px var(--mono)}
.profile-chart-summary{margin:10px 0 0;color:var(--muted);font-size:11px}
.profile-table-toggle{margin-top:8px}.profile-table-toggle summary{color:var(--aqua);font-size:11px;cursor:pointer}
.profile-table{width:100%;margin-top:8px;border-collapse:collapse;font-size:11px}
.profile-table th,.profile-table td{padding:7px 8px;border-bottom:1px solid rgba(184,219,210,.1);text-align:left}
.profile-table th{color:var(--dim);font:400 10px var(--mono);letter-spacing:.08em;text-transform:uppercase}
.profile-table .numeric{font-family:var(--mono);text-align:right}
.profile-finds code{color:var(--aqua);font:11px var(--mono)}
.profile-pill{display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:99px;color:var(--muted);font-size:10px;white-space:nowrap}
.profile-pill-winner{border-color:rgba(183,243,74,.44);background:rgba(183,243,74,.1);color:var(--mint)}
.profile-pill-shared{border-color:rgba(113,229,211,.36);background:rgba(113,229,211,.07);color:var(--aqua)}
.profile-shared-note{display:block;margin-top:3px;color:var(--dim);font-size:10px}
.profile-run{color:var(--aqua);text-decoration:none;white-space:nowrap}.profile-run:hover{text-decoration:underline}
.profile-footer{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:16px 2px 0;color:var(--dim);font-size:11px}
.profile-centered{display:grid;justify-items:center;gap:6px;max-width:460px;margin:40px auto;padding:30px 16px;text-align:center}
.profile-centered h1{margin:0;font-size:20px;letter-spacing:-.03em}.profile-centered p{margin:4px 0 10px;color:var(--muted);font-size:12px}
.profile-centered .button{margin-top:12px;text-decoration:none}
.profile-loading{color:var(--muted);font-size:12px}
.profile-privacy-settings h3{margin:0 0 6px}.profile-privacy-settings>div>p{margin:0;color:var(--muted);font-size:12px}.profile-privacy-settings a{color:var(--aqua)}
.profile-toggle{position:relative;display:flex;gap:12px;align-items:flex-start;width:100%;margin-top:14px;padding:12px;border:1px solid rgba(184,219,210,.18);border-radius:10px;background:rgba(4,23,27,.42);cursor:pointer}
.profile-toggle input{position:absolute;opacity:0;pointer-events:none}
.profile-switch{position:relative;flex:none;width:38px;height:22px;margin-top:1px;border-radius:99px;background:rgba(184,219,210,.22);transition:background .15s}
.profile-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#cfe0dc;transition:left .15s}
.profile-toggle input:checked+.profile-switch{background:rgba(183,243,74,.45)}
.profile-toggle input:checked+.profile-switch::after{left:19px;background:var(--mint)}
.profile-toggle input:focus-visible+.profile-switch{outline:2px solid var(--aqua);outline-offset:2px}
.profile-toggle input:disabled+.profile-switch{opacity:.6}
.profile-toggle strong{display:block;font-size:13px}.profile-toggle small{display:block;margin-top:2px;color:var(--muted);font-size:11px}
.profile-privacy-state{width:100%;margin:12px 0 0;padding:9px 11px;border:1px dashed rgba(184,219,210,.2);border-radius:8px;color:var(--muted);font-size:11px}.profile-privacy-state strong{color:var(--ink)}
.profile-privacy-lists{display:grid;grid-template-columns:1fr 1fr;gap:12px;width:100%;margin-top:12px}
.profile-privacy-lists h4{margin:0 0 6px;color:var(--dim);font:400 10px var(--mono);letter-spacing:.1em;text-transform:uppercase}
.profile-privacy-lists ul{margin:0;padding-left:16px;color:var(--muted);font-size:11px}.profile-privacy-lists li{margin:2px 0}
.profile-privacy-note{margin:12px 0 0;color:var(--dim);font-size:11px}
@media(max-width:760px){.profile-identity{align-items:flex-start;flex-wrap:wrap;gap:13px}.profile-avatar{width:64px;height:64px}.profile-tools{flex-basis:100%;margin-left:0}.profile-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.profile-stat-value{font-size:20px}.profile-status-legend{grid-template-columns:repeat(2,minmax(0,1fr))}.profile-hide-narrow{display:none}.profile-privacy-lists{grid-template-columns:1fr}}
`;
