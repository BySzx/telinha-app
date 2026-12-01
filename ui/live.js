const $ = (sel) => document.querySelector(sel);
const fmt = (n) => n.toLocaleString('pt-BR');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, onClick) {
  const btn = el('button', className, text);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

function layer() {
  let root = $('#liveLayer');
  if (!root) {
    root = el('div', 'live-layer');
    root.id = 'liveLayer';
    const left = el('div', 'live-col left');
    const right = el('div', 'live-col right');
    left.id = 'liveLeft';
    right.id = 'liveRight';
    root.append(left, right);
    $('#room').append(root);
  }
  return root;
}

function countdown(node, ms, onEnd) {
  const end = performance.now() + ms;
  const tick = () => {
    const left = Math.max(0, end - performance.now());
    node.textContent = `${Math.ceil(left / 1000)}s`;
    if (left > 0) node._raf = requestAnimationFrame(tick);
    else onEnd?.();
  };
  cancelAnimationFrame(node._raf);
  tick();
}

export function createLive({ send, me, openShare, toast }) {
  layer();
  let poll = null;
  let pollCard = null;
  let pollHide = 0;
  let myVote = null;

  let bet = null;
  let betCard = null;
  let betHide = 0;
  let wallet = null;
  let board = [];
  let betsEnabled = false;
  let stakeAmount = 100;
  let onDuelChange = () => {};

  function renderPoll(data, ended) {
    clearTimeout(pollHide);
    if (!pollCard || pollCard.dataset.id !== data.id) {
      pollCard?.remove();
      myVote = null;
      pollCard = el('section', 'live-card poll v-in');
      pollCard.dataset.id = data.id;
      $('#liveLeft').append(pollCard);
    }
    const total = data.counts.reduce((a, b) => a + b, 0);
    const best = Math.max(...data.counts);
    const head = el('div', 'live-head');
    head.append(el('span', 'live-kind', ended ? '📊 RESULTADO' : '📊 ENQUETE'), el('span', 'live-by', data.by));
    const timer = el('span', 'live-timer mono');
    if (!ended) head.append(timer);
    const options = el('div', 'live-options');
    data.options.forEach((label, i) => {
      const pct = total ? Math.round((data.counts[i] / total) * 100) : 0;
      const opt = button(`live-option${myVote === i ? ' mine' : ''}${ended && total && data.counts[i] === best ? ' win' : ''}`, '', () => {
        if (ended) return;
        myVote = i;
        send({ t: 'vote', id: data.id, i });
      });
      opt.disabled = ended;
      opt.style.setProperty('--pct', `${pct}%`);
      opt.append(el('span', 'live-label', label), el('span', 'live-count mono', `${data.counts[i]} · ${pct}%`));
      options.append(opt);
    });
    pollCard.replaceChildren(head, el('p', 'live-q', data.q), options);
    if (!ended) countdown(timer, data.remaining);
    if (ended) {
      poll = null;
      pollHide = setTimeout(() => {
        pollCard?.remove();
        pollCard = null;
      }, 6000);
    } else poll = data;
  }

  function roulette({ by, names, winner }) {
    $('#rouletteLayer')?.remove();
    const overlay = el('div', 'roulette-layer');
    overlay.id = 'rouletteLayer';
    const box = el('div', 'roulette v-in');
    const title = el('span', 'live-kind', `🎡 ROLETA · ${by}`);
    const slot = el('div', 'roulette-slot');
    const sub = el('p', 'roulette-sub', 'Quem vai transmitir?');
    box.append(title, slot, sub);
    overlay.append(box);
    $('#room').append(overlay);
    const winnerName = names.find((n) => n.id === winner)?.name ?? '?';
    const pool = names.length > 1 ? names : [...names, ...names];
    let i = Math.floor(Math.random() * pool.length);
    let delay = 55;
    const spin = () => {
      i = (i + 1) % pool.length;
      slot.textContent = pool[i].name;
      slot.classList.remove('tick');
      void slot.offsetWidth;
      slot.classList.add('tick');
      delay *= 1.11;
      if (delay < 420) setTimeout(spin, delay);
      else finish();
    };
    const finish = () => {
      slot.textContent = winnerName;
      slot.classList.add('winner');
      box.classList.add('done');
      if (winner === me()) {
        sub.textContent = 'Sua vez de transmitir!';
        box.append(button('btn btn-white', 'Compartilhar agora', () => {
          overlay.remove();
          openShare();
        }));
      } else sub.textContent = `${winnerName} transmite!`;
      setTimeout(() => overlay.remove(), 7000);
    };
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay && box.classList.contains('done')) overlay.remove();
    });
    spin();
  }

  function renderBet(data) {
    clearTimeout(betHide);
    bet = data;
    if (!betCard || betCard.dataset.id !== data.id) {
      betCard?.remove();
      betCard = el('section', 'live-card bet v-in');
      betCard.dataset.id = data.id;
      $('#liveRight').append(betCard);
    }
    const mine = data.stakes.find((s) => s.player === wallet?.player);
    const pool = data.totals.reduce((a, b) => a + b, 0);
    const head = el('div', 'live-head');
    head.append(el('span', 'live-kind', data.kind === 'duel' ? '⚔️ DUELO' : '🎲 APOSTA'), el('span', 'live-by', data.byName));
    const timer = el('span', 'live-timer mono');
    head.append(timer);
    const options = el('div', 'live-options');
    data.options.forEach((label, i) => {
      const pct = pool ? Math.round((data.totals[i] / pool) * 100) : 0;
      const odds = data.totals[i] ? (pool / data.totals[i]).toFixed(2) : '—';
      const canBet = data.phase === 'open' && !mine && wallet && wallet.balance >= 10;
      const opt = button(`live-option${mine?.i === i ? ' mine' : ''}`, '', () => {
        if (!canBet) return;
        const amount = Math.min(stakeAmount === 'all' ? wallet.balance : stakeAmount, wallet.balance);
        send({ t: 'bet-place', id: data.id, i, amount });
      });
      opt.disabled = !canBet;
      opt.style.setProperty('--pct', `${pct}%`);
      opt.append(el('span', 'live-label', label), el('span', 'live-count mono', `${fmt(data.totals[i])} pts · x${odds}`));
      options.append(opt);
    });
    const foot = el('div', 'bet-foot');
    if (!betsEnabled) foot.append(el('span', 'bet-note', 'Apostas offline no servidor.'));
    else if (mine) foot.append(el('span', 'bet-note', `Você apostou ${fmt(mine.amount)} em ${data.options[mine.i]}`));
    else if (data.phase === 'open' && wallet) {
      const chips = el('div', 'bet-chips');
      for (const value of [50, 100, 250, 500, 'all']) {
        chips.append(button(`bet-chip${stakeAmount === value ? ' on' : ''}`, value === 'all' ? 'Tudo' : fmt(value), () => {
          stakeAmount = value;
          renderBet(bet);
        }));
      }
      foot.append(el('span', 'bet-note', 'Valor, depois toque no lado:'), chips);
    } else if (data.phase !== 'open') foot.append(el('span', 'bet-note', 'Apostas fechadas. Esperando o resultado…'));
    if (data.by === me()) {
      const judge = el('div', 'bet-judge');
      data.options.forEach((label, i) => judge.append(button('pill-sm', `${label} ganhou`, () => send({ t: 'bet-resolve', id: data.id, i }))));
      judge.append(button('pill-sm danger', 'Cancelar', () => send({ t: 'bet-resolve', id: data.id, i: -1 })));
      foot.append(judge);
    }
    const stakes = el('p', 'bet-stakes', data.stakes.map((s) => `${s.name} ${fmt(s.amount)}→${data.options[s.i]}`).join(' · '));
    betCard.replaceChildren(head, el('p', 'live-q', data.q), options, stakes, foot);
    if (data.phase === 'open') countdown(timer, data.remaining, () => (timer.textContent = 'fechada'));
    else timer.textContent = 'fechada';
    onDuelChange(data.kind === 'duel' ? data.players : null);
  }

  function betResult(data) {
    clearTimeout(betHide);
    bet = null;
    onDuelChange(null);
    if (!betCard || betCard.dataset.id !== data.id) {
      betCard?.remove();
      betCard = el('section', 'live-card bet v-in');
      $('#liveRight').append(betCard);
    }
    const head = el('div', 'live-head');
    head.append(el('span', 'live-kind', '🏁 RESULTADO'));
    const body = [];
    if (data.winner < 0) body.push(el('p', 'live-q', `"${data.q}" foi cancelada. Pontos devolvidos.`));
    else {
      body.push(el('p', 'live-q', `${data.options[data.winner]} ganhou!`));
      if (data.refunded) body.push(el('p', 'bet-note', 'Ninguém apostou nesse lado. Pontos devolvidos.'));
      const list = el('ul', 'bet-payouts');
      for (const p of [...data.payouts].sort((a, b) => b.delta - a.delta)) {
        const li = el('li', p.delta >= 0 ? 'up' : 'down');
        li.append(el('span', '', p.name), el('span', 'mono', `${p.delta >= 0 ? '+' : ''}${fmt(p.delta)}`));
        list.append(li);
      }
      body.push(list);
      const mineDelta = data.payouts.find((p) => p.player === wallet?.player)?.delta;
      if (mineDelta) toast(mineDelta > 0 ? `Você ganhou ${fmt(mineDelta)} pontos!` : `Você perdeu ${fmt(-mineDelta)} pontos.`, 3500);
    }
    betCard.replaceChildren(head, ...body);
    betHide = setTimeout(() => {
      betCard?.remove();
      betCard = null;
    }, 9000);
  }

  function renderWallet() {
    const label = $('#betBalance');
    if (label) label.textContent = wallet ? fmt(wallet.balance) : '—';
    const list = $('#betBoard');
    if (!list) return;
    list.replaceChildren(
      ...board.slice(0, 8).map((row, i) => {
        const li = el('li', row.player === wallet?.player ? 'me' : '');
        li.append(el('span', 'mono rank', `${i + 1}`), el('span', 'who', row.name), el('span', 'mono', fmt(row.balance)));
        return li;
      }),
    );
  }

  return {
    handle(msg) {
      switch (msg.t) {
        case 'poll':
          renderPoll(msg.poll, false);
          return true;
        case 'poll-end':
          renderPoll(msg.poll, true);
          return true;
        case 'roulette':
          roulette(msg);
          return true;
        case 'features':
          betsEnabled = !!msg.bets;
          document.body.classList.toggle('bets-on', betsEnabled);
          return true;
        case 'wallet':
          if (msg.error) {
            wallet = null;
            if (msg.error === 'offline') toast('Não deu pra carregar seus pontos agora.', 3000);
          } else wallet = { ...(wallet ?? {}), balance: msg.balance, player: wallet?.player ?? null };
          renderWallet();
          if (bet) renderBet(bet);
          return true;
        case 'board':
          board = msg.rows;
          renderWallet();
          return true;
        case 'bet':
          renderBet(msg.bet);
          return true;
        case 'bet-result':
          betResult(msg);
          return true;
      }
      return false;
    },
    setPlayer(player) {
      wallet = { ...(wallet ?? { balance: 0 }), player };
    },
    get pollActive() {
      return !!poll;
    },
    get betActive() {
      return !!bet;
    },
    get betsEnabled() {
      return betsEnabled;
    },
    onDuel(fn) {
      onDuelChange = fn;
    },
  };
}
