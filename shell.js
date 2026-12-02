'use strict';

(() => {
  // Text inputs also match :focus-visible after a tap. Follow the actual input method.
  if (!document.documentElement.hasAttribute('data-atlas-input')) {
    const inputMode=document.documentElement.dataset;
    const automatic=()=>{inputMode.atlasInput='auto';};
    automatic();
    window.addEventListener('pointerdown',()=>{inputMode.atlasInput='pointer';},{capture:true,passive:true});
    window.addEventListener('keydown',event=>{
      if(event.key==='Tab' || !event.target.matches?.('input,textarea,[contenteditable="true"]'))automatic();
    },true);
    window.addEventListener('click',event=>{if(event.isTrusted && event.detail===0)automatic();},true);
    window.addEventListener('blur',automatic);
  }
  const $ = id => document.getElementById(id);
  const api = window.TripDevice;
  const base = new URL('./', location.href);
  if (new URL(location.href).searchParams.get('access') === '1') history.replaceState(null, '', base);
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('atlas-lock:' + base.pathname) : null;
  let unlocked = false, approval, storedPacket, installPrompt;
  let offlineStatus = 'Проверяем готовность к работе без сети…';

  const dialogs = [...document.querySelectorAll('.gate-dialog')];
  function showMessage(text,id='message',error=false) {
    const node=$(id);if(!node)return;
    node.classList.toggle('is-error',error);node.textContent=text;
  }
  const dialogTriggers=new WeakMap();
  for (const id of ['approval-input','pass']) {
    $(id).addEventListener('input',()=>{
      if($(id).hasAttribute('aria-invalid')){$(id).removeAttribute('aria-invalid');showMessage('');}
    });
  }
  function focusInvalid(id){
    $(id).setAttribute('aria-invalid','true');
    $(id).focus();
  }
  function openDialog(id,trigger) {
    const dialog=$(id);if(dialog.open)return;
    if(trigger)dialogTriggers.set(dialog,trigger);
    dialog.showModal();
  }
  for(const dialog of dialogs){
    dialog.querySelector('.gate-close').onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>{
      const trigger=dialogTriggers.get(dialog);
      dialogTriggers.delete(dialog);
      if(trigger?.isConnected && trigger.getClientRects().length)trigger.focus({preventScroll:true});
    });
  }
  $('open-install').onclick=e=>openDialog('install-guide',e.currentTarget);
  const phone=/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1);
  $(phone?'install-on-phone':'install-on-computer').open=true;
  function showOffline(text) {
    offlineStatus = text;
    for (const id of ['offline-state','trip-cache-state']) if ($(id)) $(id).textContent = text;
  }
  async function cacheStatus() {
    if (!('serviceWorker' in navigator)) {
      showOffline('В этом браузере приложение работает только с интернетом.'); return;
    }
    const sw = navigator.serviceWorker;
    try {
      const registration = await sw.register(new URL('sw.js',base),{scope:base.pathname});
      if (!registration.active && registration.installing) {
        const worker=registration.installing;
        worker.addEventListener('statechange',()=>{if(worker.state==='redundant')showOffline('Сохранить данные не удалось. При подключении откройте приложение ещё раз.');});
      }
      const active = (await sw.ready).active;
      const result = await new Promise(resolve => {
        const pair=new MessageChannel();
        const timer=setTimeout(()=>{pair.port1.close();resolve(false);},8000);
        pair.port1.onmessage=e=>{clearTimeout(timer);pair.port1.close();resolve(e.data?.ready===true);};
        active.postMessage({type:'ATLAS_OFFLINE_STATUS'},[pair.port2]);
      });
      showOffline(result?'Готово к работе без сети.':'Для работы без сети откройте приложение с интернетом.');
    } catch { showOffline('Не удалось сохранить данные. Подключитесь к интернету и откройте приложение снова.'); }
  }
  function refreshInstall() { if($('install-action')) $('install-action').hidden=!installPrompt; }
  window.addEventListener('beforeinstallprompt',e=>{ e.preventDefault(); installPrompt=e;refreshInstall(); });
  window.addEventListener('appinstalled',()=>{installPrompt=null;refreshInstall();});
  $('install-action').onclick=async()=>{if(installPrompt){await installPrompt.prompt();installPrompt=null;refreshInstall();}};
  window.addEventListener('online',cacheStatus);
  cacheStatus();

  async function copyFrom(id) {
    try {
      await navigator.clipboard.writeText($(id).value);
      return true;
    } catch { return false; }
  }
  function showStage(step,focus=false) {
    const page=document.querySelector('.lock-page');
    page.removeAttribute('data-entry');
    for (const element of page.querySelectorAll('.gate-bar,.gate-steps,.gate-footer,#access-hint')) element.hidden=false;
    $('start-entry').hidden=true;
    const titles=['Подключить устройство','Подтвердить устройство','Войти'];
    const hints=[
      'Передайте ссылку владельцу. Владелец сверит код с экраном вашего устройства.',
      'Вставьте ответ, полученный от владельца, на том же устройстве, с которого отправляли запрос.',
      'Введите пароль. Вход сохранится в этом браузере.'
    ];
    $('gate-title').textContent=titles[step];
    $('access-hint').textContent=hints[step];
    if(step!==2){
      const share=new URL(base);
      share.searchParams.set('access','1');
      share.hash=new URLSearchParams({request:approval.request}).toString();
      $('pair-request').value=share.href;
      $('device-fingerprint').textContent=approval.fingerprint;
      $('copy-request').disabled=false;
      $('have-approval').disabled=false;
    }
    ['pair-panel','enter-approval','unlock'].forEach((id,index)=>{$(id).hidden=index!==step;});
    $('fingerprint-panel').hidden=step===2;
    $('request-details').hidden=step===2;
    $('request-details').open=false;
    showMessage('','request-feedback');
    document.querySelectorAll('.gate-steps li').forEach((item,index)=>{
      item.classList.toggle('is-past',index<step);
      if(index===step)item.setAttribute('aria-current','step');
      else item.removeAttribute('aria-current');
    });
    $('open-trip').disabled=step!==2;
    showMessage('');
    if(focus)$('gate-title').focus();
  }
  let leavingForLock = false;
  async function lockHere(discard=false) {
    if (leavingForLock) return;
    leavingForLock = true;
    document.documentElement.style.visibility = 'hidden';
    try {
      if(!discard)await window.ATLAS_PRIVATE_PREFERENCES?.flush();
    } catch {
      // The session has already been locked in another tab. Do not redisplay its clear data.
      window.alert('Приложение заблокировано. Последние изменения в этой вкладке сохранить не удалось.');
    } finally { location.replace(base.href); }
  }
  window.addEventListener('storage',e=>{if(e.key==='trip-lock:'+base.pathname&&unlocked)lockHere();});
  if(channel)channel.onmessage=e=>{if(e.data==='locked'&&unlocked)lockHere();};
  window.addEventListener('pageshow',async e=>{if(e.persisted && unlocked && !await api.resumeSession())lockHere();});
  window.addEventListener('pagehide',e=>{
    if(e.persisted && unlocked)document.documentElement.style.visibility='hidden';
  });
  window.addEventListener('pageshow',async e=>{
    if(e.persisted && unlocked && await api.resumeSession()) document.documentElement.style.visibility='';
  });
  function addAccessMenu() {
    const save=$('save');save.id='trip-access';save.querySelector('span').textContent='Доступ';
    save.setAttribute('aria-label','Доступ и работа без сети');
    save.querySelector('use')?.setAttribute('href','#i-people');
    document.body.append(...dialogs);
    $('trip-cache-state').textContent=offlineStatus;
    $('access-install').onclick=e=>openDialog('install-guide',e.currentTarget);
    const preferences=window.ATLAS_PRIVATE_PREFERENCES;
    const discard=document.createElement('button');
    discard.id='discard-and-lock';discard.type='button';discard.className='gate-link';
    discard.textContent='Заблокировать без сохранения';discard.hidden=true;
    const lock=$('lock-trip');lock.after(discard);
    async function lockDevice(dropPending) {
      lock.disabled=discard.disabled=true;
      let deleting=false;
      try {
        if(!dropPending)await preferences.flush();
        deleting=true;
        await api.clearSession();
        channel?.postMessage('locked');
        try{localStorage.setItem('trip-lock:'+base.pathname,String(Date.now()));}catch{}
        await lockHere(dropPending);
      } catch {
        $('trip-cache-state').textContent=deleting
          ?'Устройство ещё не заблокировано. Не удалось удалить сохранённую сессию. Попробуйте снова.'
          :'Изменения не сохранены. Повторите запись или заблокируйте устройство без сохранения.';
        lock.disabled=discard.disabled=false;
      }
    }
    lock.onclick=()=>lockDevice(false);
    discard.onclick=()=>lockDevice(true);
    const message=document.createElement('p'),retry=document.createElement('button');
    message.id='preferences-status';message.setAttribute('role','status');message.hidden=true;
    retry.type='button';retry.className='gate-link';retry.textContent='Повторить сохранение';retry.hidden=true;
    $('trip-cache-state').after(message,retry);
    retry.onclick=()=>preferences.flush().catch(()=>{});
    let reset;
    function protectPending(event){
      if(!preferences.unsaved||leavingForLock)return;
      event.preventDefault();event.returnValue='';
    }
    function drawStatus() {
      clearTimeout(reset);
      if(preferences.unsaved)window.addEventListener('beforeunload',protectPending);
      else window.removeEventListener('beforeunload',protectPending);
      const state=preferences.status, label=save.querySelector('span');
      discard.hidden=state!=='error'||!preferences.unsaved;
      message.hidden=state==='idle';
      const text={idle:'',saving:'Сохраняем изменения…',saved:'Изменения сохранены.',error:'Не удалось сохранить изменения. Оставьте приложение открытым и повторите запись.','read-error':'Не удалось обновить настройки из другой вкладки. Повторите чтение.'}[state];
      message.textContent=text;retry.hidden=state!=='error'&&state!=='read-error';
      retry.textContent=state==='read-error'?'Повторить чтение':'Повторить сохранение';
      const setLabel=value=>{label.textContent=value;save.setAttribute('aria-label',value==='Доступ'?'Доступ и работа без сети':value+'. Открыть сведения о доступе');};
      if(state==='saving'){
        setLabel('Сохраняем…');
      }else if(state==='saved'){
        setLabel('Сохранено');reset=setTimeout(()=>setLabel('Доступ'),1300);
      }else setLabel(state==='error'?'Не сохранено':state==='read-error'?'Ошибка чтения':'Доступ');
    }
    preferences.on('status',drawStatus);drawStatus();
    save.onclick=()=>openDialog('trip-access-panel',save);
  }
  // All private markup and scripts come from a single authenticated AES-GCM payload.
  // Never combine user input with the decoded document.
  async function openAtlas(html) {
    const parsed=new DOMParser().parseFromString(html,'text/html');
    const scripts=[...parsed.querySelectorAll('script')].map(tag=>{
      if(tag.hasAttribute('src'))throw Error('Unexpected external script');
      const code=tag.textContent; tag.remove();return code;
    });
    if(!parsed.getElementById('route')||scripts.length<20)throw Error('Invalid private content');
    const metadata=parsed.head.querySelector('meta[name="private-settings-key"]');
    if(!metadata?.dataset.legacyPrefix || !metadata?.dataset.legacyKeys){
      throw new Error('Закройте все открытые копии приложения. Подключитесь к интернету и снова откройте ссылку для обновления.',{cause:'preferences'});
    }
    try {
      window.ATLAS_PRIVATE_PREFERENCES=await api.openPreferences(metadata.content,metadata.dataset.legacyPrefix,metadata.dataset.legacyKeys.split(' '));
    } catch {
      throw new Error('Не удалось открыть сохранённые настройки. Проверьте свободное место и разрешение хранить данные сайта, затем попробуйте ещё раз.',{cause:'preferences'});
    }
    metadata.remove();
    if(!await api.resumeSession()){lockHere();return;}
    document.title=parsed.title;
    document.documentElement.className='';
    for(const style of parsed.head.querySelectorAll('style'))document.head.append(document.importNode(style,true));
    const newBody=document.importNode(parsed.body,true);
    document.body.replaceWith(newBody);
    for(const code of scripts){const script=document.createElement('script');script.textContent=code;document.body.append(script);}
    addAccessMenu();unlocked=true;
  }
  async function packet() {
    if(!storedPacket)storedPacket=(async()=>{
      const res=await fetch(new URL('trip.enc',base),{credentials:'omit'});
      if(!res.ok)throw Error('Download');
      const bytes=new Uint8Array(await res.arrayBuffer());
      if(bytes.length<=52||new TextDecoder().decode(bytes.slice(0,8))!=='ATLAS01\0')throw Error('Package');
      return {salt:bytes.subarray(8,24),iv:bytes.subarray(24,36),data:bytes.subarray(36)};
    })().catch(e=>{storedPacket=null;throw e;});
    return storedPacket;
  }
  async function decode(key,p) {
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:p.iv},key,p.data);
    return new TextDecoder().decode(plain);
  }
  $('unlock').addEventListener('submit',async e=>{
    e.preventDefault();
    if (!approval?.approved || $('open-trip').disabled) return;
    $('open-trip').disabled=true;
    $('change-approval').disabled=true;
    showMessage('Открываем приложение…');
    try {
      const p=await packet(),key=await api.deriveSession($('pass').value,p.salt);
      const html=await decode(key,p);$('pass').value='';
      await api.saveSession(key);
      if(navigator.storage?.persist)navigator.storage.persist().catch(()=>{});
      await openAtlas(html);
    } catch(error) {
      showMessage(error.cause==='preferences'?error.message:error.name==='OperationError'?'Не удалось войти. Проверьте пароль и ответ владельца.':'Не удалось загрузить данные. Проверьте подключение к интернету и разрешите браузеру сохранять данные сайта.','message',true);
      if($('open-trip'))$('open-trip').disabled=false;
      if($('change-approval'))$('change-approval').disabled=false;
      if(error.name==='OperationError' && $('pass'))focusInvalid('pass');
    }
  });
  $('have-approval').onclick=()=>showStage(1,true);
  $('change-approval').onclick=()=>{
    $('pass').value='';
    showStage(1,true);
    $('approval-input').focus();
  };
  async function copyRequest(){
    if(!approval)return;
    const copied=await copyFrom('pair-request');
    if(copied){
      if(!$('pair-panel').hidden)showStage(1,true);
      showMessage('Запрос скопирован. Отправьте его владельцу.',$('request-details').open?'request-feedback':'message');
    }else{
      $('request-details').open=true;
      $('pair-request').focus();
      showMessage('Выделите ссылку целиком и скопируйте.','request-feedback');
    }
  }
  $('copy-request').onclick=copyRequest;
  $('copy-manually').onclick=copyRequest;
  $('enter-approval').onsubmit=async e=>{
    e.preventDefault();
    const button=$('apply-approval');button.disabled=true;
    try {
      await api.acceptApproval($('approval-input').value.trim());
      approval.approved=true;$('approval-input').value='';showStage(2,true);
      $('pass').focus();
    } catch {showMessage('Ответ не подошёл. Сверьте его с владельцем и проверьте, что отправляли запрос с этого устройства.','message',true);focusInvalid('approval-input');}
    finally{button.disabled=false;}
  };
  async function openSaved(session) {
    try {const p=await packet();await openAtlas(await decode(session,p));}
    catch(error) {
      showStage(2);
      showMessage(error.cause==='preferences'?error.message:'Не получилось открыть сохранённую копию. Подключитесь к сети и откройте приложение ещё раз.','message',true);
    }
  }
  async function start(interactive=false) {
    const button=$('start-entry');
    button.disabled=true;
    if(!api || !window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
      $('availability').hidden=!interactive;
      button.disabled=false;
      return;
    }
    try {
      approval=await api.open();
      if(approval.approved){
        const session=await api.resumeSession();
        if(session)await openSaved(session);
        else showStage(2,interactive);
      }else if(interactive)showStage(0,true);
    } catch {
      if(interactive)showMessage('Браузер не смог сохранить ключ устройства. Разрешите хранение данных и повторите попытку.','message',true);
    } finally {button.disabled=false;}
  }
  $('start-entry').onclick=()=>start(true);
  start();
})();
