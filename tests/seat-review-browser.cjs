const fs=require('node:fs'),assert=require('node:assert/strict');
const {chromium}=require(require.resolve('playwright-core',{paths:[__dirname,__dirname+'/../../portal-tools',__dirname+'/../../../portal-tools']}));
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage();
    const html=fs.readFileSync('ui/admin-dashboard.html','utf8');
    const part=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
    await page.setContent('<base href="https://example.invalid/"><body class="admin-pro-mode" style="font-family:Arial,sans-serif"><section dir="rtl" id="dashboard" class="dashboard" data-page="compensations"><div id="apPanel" class="ap-panel"></div><div id="modal"></div></section></body>');
    await page.route('https://example.invalid/**',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')}));
    await page.addStyleTag({path:'ui/admin.css'});
    const fixture=`
      const reputationBadge=()=>'',esc=String,selectedKpi=()=>'',customer=()=> 'عميل تجريبي',saudiStamp=()=> '2027-01-01 16:25',viewingDevice=()=> 'Android';
      const orders=[1,2,3,4].map(n=>({id:'o'+n,order_number:'010'+n,expires_at:'2035-01-01',status:'active'}));
      const seats=orders.map((orders,n)=>({profile_number:n+1,id:'s'+n,orders,support:{owner:true,state:'none',link:'https://example.invalid/'},activity:{portal_at:'2027-01-01',delivered_at:'2027-01-01',code_expires_at:'2027-01-01'}}));
      const state={data:{orders,accounts:[{account_assignments:seats}],compensations:[{id:'t',order_id:'o1',ticket_category:'otp_device_reset',reset_status:'pending_admin',can_review:true,can_approve:true,proof_image_mime:'image/png',raw_device_name:'Android',raw_os_version:'14',status:'submitted',customer_note:'تم تسجيل الخروج من التطبيق'}]}};
      const seatEnd=()=>0,termBadge=()=> 'متبقي 30 يوم',seatStamp=()=> '<time>2027-01-01 18:42:30</time>',seatState=()=> 'active';
      const openModal=(title,body)=>document.querySelector('#modal').innerHTML=body;
      const closeModal=()=>document.querySelector('#modal').replaceChildren();
      const calls=[],submitOrderAction=async (order,payload)=>{calls.push([order.id,payload.action]);closeModal()};
    `;
    await page.addScriptTag({content:fixture+part('const glyphs=','const metricIcons=')+
      part('function decorateCompensationFilters()','function decorateSecurityEvents(')+
      part('function renderCompensations()','async function resolveCompensation(')+
      part('function supportPanel(','function focusSupportRecord(')+
      part('function confirmSeatCancellation(','function renderSeatList(')+
      part('function appendResetButton(','function termText(')});
    await page.evaluate(()=>{renderCompensations();decorateCompensationFilters()});
    for(const width of [375,1280]){
      await page.setViewportSize({width,height:940});
      const review=page.locator('[data-reset-ticket]');
      assert.ok(await review.isVisible());
      const approve=review.locator('[data-otp-decision=approve]');
      assert.ok(await approve.isDisabled());
      await review.locator('[data-otp-removed]').check();
      assert.ok(await approve.isEnabled());
      await review.locator('[data-otp-removed]').uncheck();
      const reject=review.locator('[data-otp-decision=reject]');
      await reject.click();
      assert.ok(await approve.isHidden());
      assert.ok(await review.locator('.ap-reject-note textarea').isVisible());
      await review.locator('[data-back-review]').click();
      assert.ok(await approve.isVisible()&&await approve.isDisabled());
      assert.ok(await review.evaluate(el=>el.scrollWidth<=el.clientWidth+2 && el.getBoundingClientRect().right<=innerWidth+2),'review overflow '+width);
      if(process.env.REVIEW_PREVIEW)await review.screenshot({path:process.env.REVIEW_PREVIEW+width+'.png'});
    }
    // Match the expired, unlinked legacy ticket and a second standard case.
    await page.evaluate(()=>{
      orders[0].status='expired';
      state.data.compensations=[
        {id:'legacy',order_id:'o1',legacy_logout:true,status:'submitted',can_review:false,reason:'signed_out',evidence_image_url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='},
        {id:'regular',order_id:'o2',ticket_category:'compensation',reason:'account_not_working',status:'submitted',review_mode:'manual_review'},
        {id:'processed',order_id:'o3',status:'approved',reason:'password_changed',review_mode:'auto_approved'}
      ];
      renderCompensations();decorateCompensationFilters();
    });
    const legacy=page.locator('[data-reset-ticket=legacy]');
    for(const width of [375,820,1450]){
      await page.setViewportSize({width,height:1000});
      assert.ok(await legacy.locator('[data-otp-decision=approve]').isVisible());
      assert.ok(await legacy.locator('[data-otp-decision=approve]').isDisabled());
      assert.ok(await legacy.locator('[data-otp-decision=reject]').isDisabled());
      assert.ok(await legacy.locator('.ap-view-order').isEnabled());
      assert.match(await legacy.innerText(),/انتهى الاشتراك/);
      assert.match(await legacy.innerText(),/عرض فقط/);
      assert.doesNotMatch(await legacy.innerText(),/undefined|null/);
      assert.ok(await page.locator('.ap-case').evaluateAll(cards=>cards.every(c=>c.scrollWidth<=c.clientWidth+2&&c.getBoundingClientRect().right<=innerWidth+1)),'case width '+width);
      if(process.env.REVIEW_PREVIEW)await page.locator('#apPanel').screenshot({path:process.env.REVIEW_PREVIEW+'case'+width+'.png'});
    }
    await legacy.locator('[data-zoom-case]').click();
    assert.ok(await page.locator('#modal .ap-evidence-large').isVisible());
    await page.click('[data-comp-filter=manual]');
    assert.equal(await page.locator('.ap-case:visible').count(),2);
    await page.click('[data-comp-filter=reset]');
    assert.equal(await page.locator('.ap-case:visible').count(),1);
    await page.click('[data-comp-filter=auto]');
    assert.ok(await page.locator('[data-case-id=processed]').isVisible());
    await page.click('[data-comp-filter=all]');
    await page.fill('[data-case-search]','0102');
    assert.equal(await page.locator('.ap-case:visible').count(),1);
    assert.ok(await page.locator('[data-comp-decision=approve]').isVisible());
    await page.fill('[data-case-search]','0000000');
    assert.ok(await page.locator('[data-case-empty]').isVisible());
    await page.evaluate(()=>{
      state.data.compensations[0].can_review=true;
      renderCompensations();decorateCompensationFilters();
    });
    assert.equal(await page.inputValue('[data-case-search]'),'0000000');
    await page.fill('[data-case-search]','');
    assert.ok(await legacy.isVisible());
    assert.ok(await legacy.locator('[data-otp-decision=approve]').isDisabled());
    assert.ok(await legacy.locator('[data-otp-decision=reject]').isEnabled());
    await legacy.locator('[data-otp-decision=reject]').click();
    assert.ok(await legacy.locator('.ap-reject-note textarea').isVisible());
    await page.evaluate(()=>{
      orders[0].status='active';
      const panel=document.getElementById('apPanel');
      document.getElementById('dashboard').dataset.page='accounts';
      panel.classList.add('ap-inventory-sheet');
      panel.innerHTML='<div class="ap-seat-list">'+seats.map((s,i)=>inventorySeat(s,true,false,'active',i)).join('')+'</div>';
      panel.querySelectorAll('[data-seat-reset]').forEach(b=>appendResetButton(b,{}, {locked:true,note:'يوجد اشتراك سارٍ'},seats[b.dataset.seatReset]));
      panel.querySelectorAll('[data-cancel-seat]').forEach(b=>b.onclick=()=>confirmSeatCancellation(seats[b.dataset.cancelSeat]));
    });
    for(const width of [375,1280]){
      await page.setViewportSize({width,height:940});
      const seat=page.locator('.ap-seat-entry').first();
      const cancel=seat.locator('[data-cancel-seat]');
      assert.ok(await cancel.isVisible());
      assert.ok(await seat.evaluate(el=>el.clientWidth>=240 && el.scrollWidth<=el.clientWidth+1),'seat overflow '+width);
      assert.ok((await cancel.boundingBox()).y>=(await seat.locator('.ap-seat-time').last().boundingBox()).y);
      assert.ok((await seat.locator('[data-help-grant]').boundingBox()).y>(await seat.locator('[data-seat-reset]').boundingBox()).y);
      if(process.env.REVIEW_PREVIEW)await seat.screenshot({path:process.env.REVIEW_PREVIEW+'seat'+width+'.png'});
    }
    await page.locator('[data-cancel-seat="1"]').click();
    const form=page.locator('#apCancelSeatOrder');
    await form.locator('textarea').fill('إلغاء تجريبي');
    await form.locator('input').fill('0101');
    assert.ok(await form.locator('[type=submit]').isDisabled());
    await form.locator('input').fill('0102');
    await form.locator('[type=submit]').click();
    assert.deepEqual(await page.evaluate(()=>calls),[['o2','cancel']]);
    console.log('Admin review and seat cancellation browser tests passed');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
