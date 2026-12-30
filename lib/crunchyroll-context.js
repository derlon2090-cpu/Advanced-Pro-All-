import {platformFamily} from './browser-context.js';
import {networkCountryBadge,fetchNetworkCountry} from './network-country.js';

// The UA may describe a desktop browser on Android. Touch, CPU architecture
// and the OS in someone else's notice cannot identify the viewer.
function linuxDesktopUA(nav={}){
  const ua=String(nav.userAgent||'');
  return /\bLinux\b/i.test(ua)&&!/\bAndroid\b/i.test(ua);
}

// Display only. Browser hints never change an assignment, a session or a decision.
export function displayOS(nav={}){
  const ua=String(nav.userAgent||'');
  const hint=String(nav.userAgentData?.platform||'').trim();
  if(/playstation|xbox/i.test(ua))return /xbox/i.test(ua)?'Xbox':'PlayStation';
  if(/android[ -]?tv|google[ -]?tv/i.test(ua))return 'Android TV';
  if(/tizen|web[o0]s|smart[ -]?tv|hbbtv/i.test(ua))return 'تلفاز ذكي';
  if(/apple[ -]?tv|tvOS/i.test(ua))return 'Apple TV';
  if(/CrOS|Chrome OS/i.test(ua))return 'ChromeOS';
  if(/iPad/i.test(ua)||(/Macintosh/i.test(ua)&&Number(nav.maxTouchPoints)>1))return 'iPadOS';
  const family=platformFamily(ua,hint,Number(nav.maxTouchPoints)||0);
  const explicitAndroid=/^Android$/i.test(hint||String(nav.platform||'').trim());
  if(explicitAndroid&&(family==='linux'||family==='other'))return 'Android';
  if(family==='other'&&(/\b(?:Ubuntu|Debian|Fedora|Mint|Arch Linux)\b/i.test(ua)||/^Linux (?:x86_64|i[3-6]86)$/i.test(nav.platform||'')))return 'Linux';
  return ({ios:'iOS',macos:'macOS',windows:'Windows',android:'Android',linux:'Linux'})[family]||'';
}

// Normalize display labels only. Never use these values for authentication or attribution.
export function systemLabel(value){
  if(typeof value!=='string'||value.length>140||/[<>\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value))return '';
  if(/\biPadOS\b/i.test(value))return 'iPadOS';
  if(/\biOS\b/i.test(value))return 'iOS';
  if(/\btv\b/i.test(value)&&!/(?:Android|Apple|Google)[ -]?TV/i.test(value))return 'TV';
  return displayOS({userAgent:value});
}

export function platformDetails(viewer,notice){
  const viewer_os=systemLabel(viewer)||null;
  const notice_os=systemLabel(notice)||null;
  return {viewer_os,notice_os,platform_delta_noted:Boolean(viewer_os&&notice_os&&viewer_os!==notice_os)};
}

export function showNoticeSystems(box, nav, data){
  if(!box)return;
  const viewer=displayOS(nav);
  const reported=data?.reported_device_os;
  const {notice_os,platform_delta_noted}=platformDetails(viewer,reported||data?.verified_crunchyroll_client);
  const where=notice_os&&displayNoticePlace(data?.reported_location);
  box.hidden=!data;
  box.querySelector('[data-local-system]').textContent=data?(viewer||'غير متاح'):'';
  box.querySelector('[data-notice-system]').textContent=data?([notice_os,where].filter(Boolean).join(' · ')||'غير متاح'):'';
  box.querySelector('[data-system-source]').textContent=reported||!notice_os?'إشعار كرانشي':'نظام التطبيق';
  box.querySelector('[data-system-badge]').hidden=!platform_delta_noted;
  const context=box.querySelector('[data-system-context]');
  if(context){
    let note='';
    if(data&&viewer==='Android'&&linuxDesktopUA(nav))note='المنصة المعلنة Android، ويعرض المتصفح تعريف Linux.';
    else if(viewer==='Linux'&&notice_os==='Android')note='قد يعرّف المتصفح جهاز Android باسم Linux في وضع سطح المكتب.';
    context.hidden=!note;
    context.textContent=note;
  }
}

// Format provider-supplied labels only, without inferring a customer location.
export function displayNoticePlace(value){
  if(typeof value!=='string'||value.length>140||/[<>\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value))return '';
  const text=value.trim();
  const parts=/^(?:(Near)\s+)?([^,،]+?)\s*[,،]\s*([A-Za-z]{2})$/i.exec(text);
  if(!parts)return text;
  const country=parts[3].toUpperCase();
  const city=parts[2].trim();
  const name=country==='SA'&&/^kham[iy]s[ -]+mushai?t$/i.test(city)?'خميس مشيط':city;
  const region=networkCountryBadge(country).name;
  if(!region||region===country)return text;
  return (parts[1]?'بالقرب من ':'')+name+'، '+region;
}

export function mountDeviceContext(doc,nav,lookup=fetchNetworkCountry){
  const label=displayOS(nav);
  const row=doc.getElementById('entryContext');
  const os=doc.getElementById('entryOs');
  const detail=doc.getElementById('detailOs');
  const country=doc.getElementById('entryCountry');
  if(!row||!os||!country||!detail)return;
  if(label){
    os.textContent=label;
    detail.textContent=label;
    detail.hidden=false;
    row.hidden=false;
    row.dataset.mobile=String(['iOS','Android','iPadOS'].includes(label));
  }
  // Country lookup is optional and never delays the form. Do not request GPS.
  if(!row.hidden)Promise.resolve().then(lookup).then(code=>{
    const badge=networkCountryBadge(code);
    if(!badge.name)return;
    country.textContent=badge.flag+' '+badge.name;
    country.hidden=false;
  }).catch(()=>{country.hidden=true});
}
