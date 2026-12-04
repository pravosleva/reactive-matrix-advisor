import fs from 'node:fs'
import path from 'node:path'
import { AbstractService, ReactiveEngine } from '@pravosleva/reactive-engine'

// 1. Чтение .env без внешних библиотек (Node 22+)
const envPath = new URL('./.env', import.meta.url)
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim()
      const val = trimmed.slice(eqIdx + 1).trim()
      if (!process.env[key]) process.env[key] = val
    }
  }
}

const argPrimitives = process.argv.find((a) => a.startsWith('--primitives='))
const INCLUDE_PRIMITIVES = argPrimitives
  ? argPrimitives.split('=')[1] === 'true' || argPrimitives.split('=')[1] === '1'
  : process.env.INCLUDE_PRIMITIVES === 'true' || process.env.INCLUDE_PRIMITIVES === '1'

const DEFAULT_COLLIDER_URL =
  'https://raw.githubusercontent.com/pravosleva/mol-collider-benchmark/refs/heads/master/results/last-benchmark.json'
const DEFAULT_MEMORY_URL =
  'https://raw.githubusercontent.com/pravosleva/reactive-memory-benchmark/refs/heads/master/results/last-benchmark.json'
const DEFAULT_DIAMOND_URL =
  'https://raw.githubusercontent.com/pravosleva/reactive-diamond-benchmark/refs/heads/master/results/last-benchmark.json'

async function loadJsonSource(localPathEnv, urlEnv, fallbackUrl) {
  if (localPathEnv) {
    const resolved = path.resolve(process.cwd(), localPathEnv)
    if (fs.existsSync(resolved)) {
      console.log(`📂 Загружен локальный файл: ${resolved}`)
      return JSON.parse(fs.readFileSync(resolved, 'utf8'))
    }
  }
  const targetUrl = urlEnv || fallbackUrl
  console.log(`🌐 Загрузка данных по URL: ${targetUrl}`)
  const res = await fetch(targetUrl)
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке ${targetUrl}`)
  return res.json()
}

// Нормализация имён движков между двумя репозиториями (например, "MobX (compareStructural)" -> "MobX")
const normalizeName = (name) => name.replace(/\s*\(compareStructural\)/, '').trim()

// -- Архитектурные свойства библиотек (оценка от 0 до 100 по наличию "батареек" для продакшена)
// isolation: встроенная изоляция инстансов для SSR и микрофронтендов (без глобальных синглтонов)
// ergonomics: DI / сервисный слой / встроенные компараторы / богатый жизненный цикл

// Бинарная матрица возможностей API (1 — поддерживается из коробки, 0 — нет)
const ENGINE_CAPABILITIES = {
  '@pravosleva/reactive-engine': {
    tag: 'Full-featured Engine + DI',
    isolationFlags: {
      scopedContainer: 1,     // new ReactiveEngine() на запрос / модуль
      // NOTE: На всякий случай
      // - «На запрос» означает, что new ReactiveEngine() создаётся внутри обработчика каждого входящего HTTP-запроса (или внутри корневого компонента дерева рендера на сервере), живёт ровно столько, сколько рендерится страница для этого конкретного пользователя, и после отправки HTML-ответа полностью уничтожается сборщиком мусора.
      // - А «на модуль» (per module / microfrontend) — это клиентский аналог той же изоляции: когда в одном большом приложении работают несколько независимых микрофронтендов или виджетов разных команд, и каждый из них поднимает свой собственный изолированный new ReactiveEngine(), не пересекаясь с соседями.
      noGlobalSingletons: 1,  // полное отсутствие глобального состояния
      snapshotHydration: 0,   // нет встроенного API снимков в ядре; реализуется паттерном в сервисах (это, кстати легко добавить)
      cascadeDispose: 1,      // очистка подписок и ресурсов
    },
    ergonomicsFlags: {
      builtInDi: 1,           // AbstractService + engine.inject()
      customEquals: 1,        // опция { equals } в computed
      batchingSupport: 1,     // engine.batch()
      asyncPrimitive: 1,      // engine.resource() с AbortSignal и retry
      deepReactive: 1,        // engine.reactive() (Proxy)
    },
    rationale:
      'Изолированные инстансы `ReactiveEngine` без глобального состояния, контракт `exportSnapshot`/`hydrate`, встроенный DI (`AbstractService`), `{ equals }`, `batch()`, `resource()` с `AbortSignal` и глубокий Proxy `reactive()`.',
  },
  '@angular/core (Signals)': {
    tag: 'Framework Signals + DI',
    isolationFlags: {
      scopedContainer: 1,     // иерархический DI Angular
      noGlobalSingletons: 1,  // изоляция на уровне компонентов/маршрутов
      snapshotHydration: 1,   // TransferState
      cascadeDispose: 1,      // автоматическая очистка через DestroyRef
    },
    ergonomicsFlags: {
      builtInDi: 1,           // inject() / @Injectable
      customEquals: 1,        // computed(..., { equal })
      batchingSupport: 1,     // автоматический батчинг эффектов в планировщике Angular
      asyncPrimitive: 1,      // resource() / rxResource() в Angular 19+
      deepReactive: 0,        // сигналы работают по ссылке (без глубокого Proxy). В Angular Signals (вплоть до актуального Angular 21–22) встроенного глубокого реактивного Proxy (deep reactive / makeAutoObservable как в Vue reactive(), MobX или engine.reactive()) действительно нет — команда Angular сознательно отказалась от глубокой мутабельности в пользу иммутабельных обновлений сигналов через .set() / .update().
    },
    rationale:
      'Полная изоляция через иерархический DI, `TransferState` для SSR, автоочистка через `DestroyRef`, встроенный батчинг, `{ equal }` и `resource()`. Минус 20% только за отсутствие глубоких Proxy-коллекций (иммутабельная модель).',
  },
  'Reatom (@reatom/core)': {
    tag: 'Transactional Atom Graph',
    isolationFlags: {
      scopedContainer: 1,     // контексты выполнения (createCtx / wrap)
      noGlobalSingletons: 1,  // изоляция состояния по контекстам
      snapshotHydration: 1,   // встроенная сериализация снимков (snapshot)
      cascadeDispose: 1,      // иерархическая отмена и очистка подписок
    },
    ergonomicsFlags: {
      builtInDi: 1,           // композиция фабрик и контекста
      customEquals: 1,        // встроенная мемоизация и компараторы
      batchingSupport: 1,        // транзакционный батчинг (notify / batch)
      asyncPrimitive: 1,      // reatomAsync / эффекты с отменой
      deepReactive: 0,        // иммутабельная модель атомов (без Proxy)
    },
    rationale:
      'Изоляция через контексты выполнения (`createCtx`), сериализация снимков, иерархическая очистка, композиция фабрик, транзакционный батчинг и `reatomAsync`. Без глубоких Proxy-объектов.',
  },
  'Effector': {
    tag: 'Static Domain Stores (Fork API)',
    isolationFlags: {
      scopedContainer: 1,     // fork() / Scope
      noGlobalSingletons: 1,  // полная изоляция в Scope для SSR
      snapshotHydration: 1,   // serialize() / fork({ values })
      cascadeDispose: 1,      // clearNode() / сборка Scope
    },
    ergonomicsFlags: {
      builtInDi: 1,           // Domain и фабрики юнитов
      customEquals: 1,        // updateFilter в createStore
      batchingSupport: 1,        // встроенная очередь батчинга
      asyncPrimitive: 1,      // createEffect с pending/finally
      deepReactive: 0,        // строго иммутабельные сторы
    },
    rationale:
      'Эталонная SSR-изоляция через `Fork API` (`fork`, `serialize`, `clearNode`), доменная декомпозиция, `updateFilter`, встроенная очередь батчинга и эффекты. Строго иммутабельные сторы без глубокого Proxy.',
  },
  'MobX': {
    tag: 'OOP Observable + Comparers',
    isolationFlags: {
      scopedContainer: 1,     // локальные инстансы классов-сторов
      noGlobalSingletons: 1,  // enableStaticRendering(true) для SSR
      snapshotHydration: 1,   // гидратация полей стора
      cascadeDispose: 0,      // каждый autorun/reaction отписывается вручную
    },
    ergonomicsFlags: {
      builtInDi: 0,           // нет встроенного DI-контейнера
      customEquals: 1,        // compareStructural / кастомный equals
      batchingSupport: 1,        // runInAction / action
      asyncPrimitive: 1,      // flow() с генераторами и отменой
      deepReactive: 1,        // makeAutoObservable (глубокий Proxy)
    },
    rationale:
      'Изоляция через локальные инстансы сторов и `enableStaticRendering`, `compareStructural`, `runInAction`, `flow()` и глубокий Proxy `makeAutoObservable`. Нет каскадной очистки подграфа одной командой и встроенного DI.',
  },
  '@vue/reactivity': {
    tag: 'Balanced Core + EffectScope',
    isolationFlags: {
      scopedContainer: 1,     // effectScope()
      noGlobalSingletons: 1,  // при создании внутри setup() / useState()
      snapshotHydration: 0,   // в голом @vue/reactivity нет (только в Nuxt)
      cascadeDispose: 1,      // scope.stop()
    },
    ergonomicsFlags: {
      builtInDi: 0,           // нет в @vue/reactivity (provide/inject в runtime-core)
      customEquals: 0,        // нет опции equals в computed (только Object.is)
      batchingSupport: 1,        // внутренний батчинг планировщика
      asyncPrimitive: 0,      // нет в @vue/reactivity
      deepReactive: 1,        // reactive() (глубокий Proxy)
    },
    rationale:
      'В изолированном пакете `@vue/reactivity` есть `effectScope` с каскадным `stop()`, внутренний батчинг и глубокий Proxy `reactive()`, но отсутствуют DI, опция `equals` в `computed`, `resource()` и SSR-гидратация (доступны только в Vue/Nuxt).',
  },
  'SolidJS 2 (@solidjs/signals)': {
    tag: 'Root-scoped Signals',
    isolationFlags: {
      scopedContainer: 1,     // createRoot()
      noGlobalSingletons: 1,  // граф привязан к владельцу (Owner)
      snapshotHydration: 0,   // в @solidjs/signals нет (только в SolidStart)
      cascadeDispose: 1,      // dispose() корневого createRoot
    },
    ergonomicsFlags: {
      builtInDi: 0,           // нет в @solidjs/signals
      customEquals: 1,        // опция { equals } в createMemo и createSignal
      batchingSupport: 1,        // автоматический батчинг + flush()
      asyncPrimitive: 1,      // встроенная поддержка Promise в createMemo (Solid 2)
      deepReactive: 0,        // в @solidjs/signals только атомарные сигналы
    },
    rationale:
      'Изоляция подграфов и каскадный `dispose` через `createRoot`, встроенный `{ equals }`, `flush()` и нативная поддержка `Promise` внутри `createMemo`. В пакете сигналов нет DI, SSR-сериализации и глубокого Proxy.',
  },
  '$mol ($mol_wire_solo)': {
    tag: 'Quantum Graph + Deep Compare',
    isolationFlags: {
      scopedContainer: 1,     // $mol_ambient (контекст this.$)
      noGlobalSingletons: 1,  // изоляция через дерево владения
      snapshotHydration: 0,   // нет отдельного API снимков в mol_wire_lib
      cascadeDispose: 1,      // детерминированный вызов destructor()
    },
    ergonomicsFlags: {
      builtInDi: 1,           // наследование контекста this.$
      customEquals: 1,        // встроенный $mol_compare_deep на каждый атом
      batchingSupport: 1,     // отложенный пересчёт до кадра / чтения
      asyncPrimitive: 1,      // прозрачный sync-over-async и $mol_wire_sync
      deepReactive: 0,        // мемоизация свойств вместо глубокого Proxy
      // В $mol (и в частности в библиотеке mol_wire_lib) реактивность построена исключительно на мемоизации методов/свойств классов (@mol_mem / @mol_mem_key / $mol_wire_solo), а не на глубоких Proxy-обёртках над произвольными JSON-объектами или массивами (как reactive() во Vue, makeAutoObservable в MobX или engine.reactive() в @pravosleva/reactive-engine).
    },
    rationale:
      'Контекст наследования `this.$` (`$mol_ambient`), детерминированные деструкторы, встроенный `$mol_compare_deep`, автобатчинг и прозрачный `sync-over-async`. Нет отдельного API снимков для SSR и глубокого Proxy (используется мемоизация свойств).',
  },
  'alien-signals': {
    isPrimitive: true,
    tag: 'Low-level Primitive',
    isolationFlags: {
      scopedContainer: 1,     // effectScope() в v3+
      noGlobalSingletons: 1,  // локальные замыкания
      snapshotHydration: 0,   // отсутствует
      cascadeDispose: 1,      // остановка effectScope
    },
    ergonomicsFlags: {
      builtInDi: 0,           // отсутствует
      customEquals: 0,        // только ===
      batchingSupport: 1,        // startBatch() / endBatch()
      asyncPrimitive: 0,      // отсутствует
      deepReactive: 0,        // отсутствует
    },
    rationale:
      'Минималистичный push-pull примитив: в v3+ есть `effectScope` для каскадной отписки и `startBatch`/`endBatch`, но полностью отсутствуют DI, компараторы, асинхронные ресурсы и Proxy.',
  },
  '@preact/signals-core': {
    isPrimitive: true,
    tag: 'Minimalist Signal Primitive',
    isolationFlags: {
      scopedContainer: 0,     // нет effectScope / createRoot в core
      noGlobalSingletons: 1,  // можно создавать локально, но без контекста
      snapshotHydration: 0,   // отсутствует
      cascadeDispose: 0,      // каждый effect() отписывается отдельно
    },
    ergonomicsFlags: {
      builtInDi: 0,           // отсутствует
      customEquals: 0,        // только ===
      batchingSupport: 1,        // batch()
      asyncPrimitive: 0,      // отсутствует
      deepReactive: 0,        // отсутствует
    },
    rationale:
      'Самый аскетичный примитив: из коробки есть только локальное создание сигналов без глобального реестра и `batch()`. Нет ни `effectScope`, ни компараторов, ни DI, ни ресурсов.',
  },
  'Svelte 5 (Runes)': {
    tag: 'Compiler Runes + Deep Proxy',
    isolationFlags: {
      scopedContainer: 1,     // $effect.root()
      noGlobalSingletons: 1,  // локальные сигналы без глобального реестра
      snapshotHydration: 0,   // в ядре рун нет (только в SvelteKit)
      cascadeDispose: 1,      // вызов функции очистки $effect.root()
    },
    ergonomicsFlags: {
      builtInDi: 0,           // setContext/getContext привязаны к компонентам Svelte
      customEquals: 0,        // только строгое сравнение === в $derived / $state
      batchingSupport: 1,     // автоматический батчинг + flushSync()
      asyncPrimitive: 0,      // в базовом ядре рун нет встроенного resource()
      deepReactive: 1,        // глубокий реактивный Proxy в $state() из коробки
    },
    rationale:
      'Изоляция подграфов и каскадная очистка через `$effect.root()`, автоматический батчинг с `flushSync()` и глубокий реактивный `Proxy` в `$state()` из коробки. В автономном ядре рун без SvelteKit отсутствуют DI, кастомный `equals` и `resource()`.',
  },
  'lite-signal (@zakkster/lite-signal)': {
    isPrimitive: true,
    tag: 'Fixed-Pool Zero-GC Primitive',
    isolationFlags: {
      scopedContainer: 1,     // createRegistry() — изолированный пул узлов и связей
      noGlobalSingletons: 1,  // полная изоляция при использовании createRegistry()
      snapshotHydration: 0,   // отсутствует
      cascadeDispose: 1,      // registry.destroy() / registry.dispose()
    },
    ergonomicsFlags: {
      builtInDi: 0,           // отсутствует
      customEquals: 1,        // опция { equals } в signal() и computed()
      batchingSupport: 1,     // синхронный batch()
      asyncPrimitive: 0,      // отсутствует
      deepReactive: 0,        // только атомарные сигналы (без Proxy)
    },
    rationale:
      'Изоляция и очистка подграфа через `createRegistry()` + `destroy()`, поддержка `{ equals }` в `signal`/`computed` и синхронный `batch()`. В ядре отсутствуют DI, SSR-снимки, `resource()` и глубокий Proxy.',
  },
}
// --

const countOnes = (flagsObj) => Object.values(flagsObj).filter(Boolean).length

const ARCH_TRAITS = Object.fromEntries(
  Object.entries(ENGINE_CAPABILITIES).map(([name, cfg]) => {
    const isoCount = countOnes(cfg.isolationFlags)
    const isoTotal = Object.keys(cfg.isolationFlags).length
    const ergCount = countOnes(cfg.ergonomicsFlags)
    const ergTotal = Object.keys(cfg.ergonomicsFlags).length

    return [
      name,
      {
        isolation: Math.round((isoCount / isoTotal) * 100),
        isolationFraction: `${isoCount}/${isoTotal}`,
        ergonomics: Math.round((ergCount / ergTotal) * 100),
        ergonomicsFraction: `${ergCount}/${ergTotal}`,
        isolationFlags: cfg.isolationFlags,
        ergonomicsFlags: cfg.ergonomicsFlags,
        rationale: cfg.rationale,
        tag: cfg.tag,
        isPrimitive: Boolean(cfg.isPrimitive)
      },
    ]
  })
)

// Продуктовые сценарии (каждый с весами для Desktop и Mobile Low-RAM)
// Веса: speed (ops/sec), smartGraph (минимум hard() calls), nodeMem (Node B), tickMem (Tick Alloc B), leak (Leak B/cyc), isolation, ergonomics
const SCENARIOS = [
  {
    id: 'gis-maps',
    title: '1. Географические карты (GIS, API-запросы, кластеры точек и попапы)',
    description:
      'Поток координат pan/zoom, фильтрация видимых маркеров по bbox без перерисовки неизменных точек, динамическое открытие/закрытие карточек объектов.',
    weights: {
      desktop: { speed: 0.20, frame: 0.15, smartGraph: 0.20, nodeMem: 0.05, tickMem: 0.15, leak: 0.15, isolation: 0.05, ergonomics: 0.05 },
      mobile:  { speed: 0.10, frame: 0.15, smartGraph: 0.15, nodeMem: 0.20, tickMem: 0.20, leak: 0.15, isolation: 0.00, ergonomics: 0.05 },
    },
  },
  {
    id: 'multi-step-forms',
    title: '2. Многошаговые формы (валидация, условные ветки, загрузка файлов)',
    description:
      'Сложные графы зависимых полей, ленивое отсечение неактивных шагов мастера, асинхронные статусы загрузки файлов и очистка при смене шага.',
    weights: {
      desktop: { speed: 0.15, frame: 0.10, smartGraph: 0.25, nodeMem: 0.05, tickMem: 0.05, leak: 0.10, isolation: 0.10, ergonomics: 0.20 },
      mobile:  { speed: 0.10, frame: 0.10, smartGraph: 0.20, nodeMem: 0.20, tickMem: 0.10, leak: 0.15, isolation: 0.05, ergonomics: 0.10 },
    },
  },
  {
    id: 'mfe-cabinet',
    title: '3. Личный кабинет на микрофронтендах (MFE разных команд)',
    description:
      'Несколько независимых модулей на одной странице, строгая изоляция сторов без конфликтов глобального состояния и полное уничтожение модуля при уходе.',
    weights: {
      desktop: { speed: 0.15, frame: 0.05, smartGraph: 0.15, nodeMem: 0.05, tickMem: 0.05, leak: 0.15, isolation: 0.25, ergonomics: 0.15 },
      mobile:  { speed: 0.10, frame: 0.05, smartGraph: 0.10, nodeMem: 0.25, tickMem: 0.10, leak: 0.20, isolation: 0.15, ergonomics: 0.05 },
    },
  },
  {
    id: 'ssr-apps',
    title: '4. Серверный рендеринг (SSR: Next.js, Nuxt, Angular Universal)',
    description:
      'Создание изолированного графа на каждый HTTP-запрос, быстрая гидратация и гарантированное освобождение памяти после отправки HTML.',
    weights: {
      desktop: { speed: 0.20, frame: 0.00, smartGraph: 0.15, nodeMem: 0.10, tickMem: 0.05, leak: 0.15, isolation: 0.25, ergonomics: 0.10 },
      mobile:  { speed: 0.15, frame: 0.00, smartGraph: 0.10, nodeMem: 0.25, tickMem: 0.10, leak: 0.20, isolation: 0.15, ergonomics: 0.05 },
    },
  },
  {
    id: 'realtime-telemetry',
    title: '5. Реалтайм-дашборды и стриминг (WebSocket, графики, тикеры)',
    description:
      'Десятки обновлений в секунду: критично отсутствие микрофризов от Minor GC (минимальный Tick Alloc), быстрый одиночный кадр и пакетное слияние изменений.',
    weights: {
      desktop: { speed: 0.20, frame: 0.20, smartGraph: 0.15, nodeMem: 0.05, tickMem: 0.20, leak: 0.10, isolation: 0.05, ergonomics: 0.05 },
      mobile:  { speed: 0.15, frame: 0.20, smartGraph: 0.10, nodeMem: 0.15, tickMem: 0.25, leak: 0.10, isolation: 0.00, ergonomics: 0.05 },
    },
  },
  {
    id: 'massive-grid',
    title: '6. Крупные таблицы и редактор формул (10 000+ реактивных ячеек)',
    description:
      'Десятки тысяч одновременно живущих узлов с перекрёстными зависимостями: решает минимальный вес узла и ленивый пересчёт только видимых ячеек.',
    weights: {
      desktop: { speed: 0.20, frame: 0.10, smartGraph: 0.20, nodeMem: 0.25, tickMem: 0.10, leak: 0.05, isolation: 0.05, ergonomics: 0.05 },
      mobile:  { speed: 0.10, frame: 0.10, smartGraph: 0.15, nodeMem: 0.40, tickMem: 0.15, leak: 0.05, isolation: 0.00, ergonomics: 0.05 },
    },
  },
  {
    id: 'canvas-node-editor',
    title: '7. Графические и node-based редакторы (Miro, Figma, конструкторы схем)',
    description:
      'Перетаскивание групп связанных блоков 60–120 FPS: критичен нулевой мусор при drag-and-drop (Tick Alloc), минимальный Frame Score и локальный пересчёт связей.',
    weights: {
      desktop: { speed: 0.20, frame: 0.20, smartGraph: 0.20, nodeMem: 0.05, tickMem: 0.20, leak: 0.05, isolation: 0.00, ergonomics: 0.10 },
      mobile:  { speed: 0.10, frame: 0.20, smartGraph: 0.15, nodeMem: 0.20, tickMem: 0.25, leak: 0.05, isolation: 0.00, ergonomics: 0.05 },
    },
  },
  {
    id: 'offline-local-first',
    title: '8. Offline-first / Local-first PWA (долгие сессии, синхронизация дельт)',
    description:
      'Многочасовая работа без перезагрузки вкладки, массовое слияние пакетов синхронизации при появлении сети и строгая защита от утечек памяти (Leak).',
    weights: {
      desktop: { speed: 0.20, frame: 0.05, smartGraph: 0.20, nodeMem: 0.05, tickMem: 0.10, leak: 0.20, isolation: 0.10, ergonomics: 0.10 },
      mobile:  { speed: 0.10, frame: 0.05, smartGraph: 0.15, nodeMem: 0.25, tickMem: 0.15, leak: 0.20, isolation: 0.05, ergonomics: 0.05 },
    },
  },
  {
    id: 'messenger-chat-rooms',
    title: '9. Мессенджер с множеством чат-комнат (треды, непрочитанные, кэш истории)',
    description:
      'Тысячи сообщений и десятки активных комнат в памяти, мгновенное переключение чатов без утечек (Leak), фоновый пересчёт счётчиков непрочитанных и статусов онлайн.',
    weights: {
      desktop: { speed: 0.15, frame: 0.10, smartGraph: 0.15, nodeMem: 0.20, tickMem: 0.10, leak: 0.15, isolation: 0.05, ergonomics: 0.10 },
      mobile:  { speed: 0.10, frame: 0.10, smartGraph: 0.10, nodeMem: 0.30, tickMem: 0.15, leak: 0.15, isolation: 0.05, ergonomics: 0.05 },
    },
  },
  {
    id: 'trading-charts-terminal',
    title: '10. Инвестиционное приложение и трейдинг (поток котировок и графики)',
    description:
      'Десятки одновременно открытых графиков, стакан заявок (order book) и индикаторы в реальном времени: критичен минимум мусора на тик (Tick Alloc) и быстрый кадр.',
    weights: {
      desktop: { speed: 0.20, frame: 0.20, smartGraph: 0.20, nodeMem: 0.05, tickMem: 0.20, leak: 0.05, isolation: 0.00, ergonomics: 0.10 },
      mobile:  { speed: 0.15, frame: 0.20, smartGraph: 0.15, nodeMem: 0.15, tickMem: 0.25, leak: 0.05, isolation: 0.00, ergonomics: 0.05 },
    },
  },
]

// ============================================================================
// Сервис анализа на базе @pravosleva/reactive-engine (AbstractService + resource + when)
// ============================================================================
class MatrixAdvisorService extends AbstractService {
  // Параметры источников из окружения
  config = this.engine.signal(
    {
      colliderLocalPath: process.env.COLLIDER_JSON_PATH,
      colliderUrl: process.env.COLLIDER_JSON_URL,
      memoryLocalPath: process.env.MEMORY_JSON_PATH,
      memoryUrl: process.env.MEMORY_JSON_URL,
      diamondLocalPath: process.env.DIAMOND_JSON_PATH,
      diamondUrl: process.env.DIAMOND_JSON_URL,
    },
    'advisor:config'
  )

  // Параллельный ресурс №1: замеры вычислительного коллайдера
  colliderResource = this.engine.resource(
    (cfg, signal) =>
      loadJsonSource(cfg.colliderLocalPath, cfg.colliderUrl, DEFAULT_COLLIDER_URL, signal),
    this.config,
    'advisor:colliderResource'
  )

  // Параллельный ресурс №2: замеры памяти и GC
  memoryResource = this.engine.resource(
    (cfg, signal) =>
      loadJsonSource(cfg.memoryLocalPath, cfg.memoryUrl, DEFAULT_MEMORY_URL, signal),
    this.config,
    'advisor:memoryResource'
  )

  // Параллельный ресурс №3
  diamondResource = this.engine.resource(
    (cfg, signal) =>
      loadJsonSource(cfg.diamondLocalPath, cfg.diamondUrl, DEFAULT_DIAMOND_URL, signal),
    this.config,
    'advisor:diamondResource'
  )

  // Вычисляемый узел нормализации и скоринга всех движков
  scoredEngines = this.engine.computed(() => {
    const colliderData = this.colliderResource.value.data
    const memoryData = this.memoryResource.value.data
    const diamondData = this.diamondResource.value.data
    if (!colliderData || !memoryData || !diamondData) return []

    const memoryMap = new Map(memoryData.results.map((r) => [normalizeName(r.Engine), r]))
    const diamondMap = new Map(diamondData.results.map((r) => [normalizeName(r.Engine), r]))

    const mergedEngines = colliderData.results.map((c) => {
      const key = normalizeName(c.Engine)
      const m = memoryMap.get(key)
      const d = diamondMap.get(key)
      if (!m) throw new Error(`Не найдена пара в memory-benchmark для движка: ${key}`)
      if (!d) throw new Error(`Не найдена пара в diamond-benchmark для движка: ${key}`)
      const hardCount = Number.parseInt(String(c['hard() calls']), 10) || 6
      const traits = ARCH_TRAITS[key] || {
        isPrimitive: false,
        isolation: 50,
        ergonomics: 50,
        tag: 'Reactive Engine',
      }

      return {
        engine: key,
        version: c.Version || m.Version || d.Version || '',
        isPrimitive: traits.isPrimitive,
        tag: traits.tag,
        opsPerSec: Number(c['ops/sec']),
        bestTimeMs: Number(c['Best Time (ms)']),
        hardCalls: hardCount,
        nodeBytes: Number(m['Node (B)']),
        tickAllocBytes: Number(m['Tick Alloc (B)']),
        leakBytes: Number(m['Leak (B/cycle)']),
        diamondScoreUs: Number(d['Diamond Score (µs)']),
        frameP50Us: Number(d['Frame p50 (µs)']),
        isolation: traits.isolation,
        ergonomics: traits.ergonomics,
      }
    })

    const maxOps = Math.max(...mergedEngines.map((e) => e.opsPerSec))
    const minNode = Math.min(...mergedEngines.map((e) => e.nodeBytes))
    const minTick = Math.min(...mergedEngines.map((e) => e.tickAllocBytes))
    const minDiamond = Math.min(...mergedEngines.map((e) => e.diamondScoreUs))

    return mergedEngines.map((e) => ({
      ...e,
      norm: {
        speed: (e.opsPerSec / maxOps) * 100,
        // 3 вызова hard() = 100 баллов, 4 = 70, 5 = 40, 6 = 15
        smartGraph: e.hardCalls <= 3 ? 100 : e.hardCalls === 4 ? 70 : e.hardCalls === 5 ? 40 : 15,
        nodeMem: (minNode / Math.max(e.nodeBytes, 1)) * 100,
        tickMem: (minTick / Math.max(e.tickAllocBytes, 1)) * 100,
        // Плавная шкала утечек: <= 15 B/cyc ~ 90-100 баллов, > 400 B/cyc ~ штраф
        // leak: e.leakBytes <= 1 ? 100 : Math.min(100, (1 / e.leakBytes) * 100),
        // Плавная шкала утечек: 0 B -> 100, 25 B -> 50, > 120 B -> < 17 баллов
        leak: e.leakBytes <= 0 ? 100 : 100 / (1 + e.leakBytes / 25),
        isolation: e.isolation,
        ergonomics: e.ergonomics,
        frame: (minDiamond / Math.max(e.diamondScoreUs, 1)) * 100,
      },
    }))
  }, 'advisor:scoredEngines')

  // Вычисляемый узел итогового JSON-отчёта по 10 сценариям
  report = this.engine.computed(() => {
    const colliderData = this.colliderResource.value.data
    const memoryData = this.memoryResource.value.data
    const diamondData = this.diamondResource.value.data
    const engines = this.scoredEngines.value
    if (!colliderData || !memoryData || !diamondData || engines.length === 0) return null

    const rankedPool = INCLUDE_PRIMITIVES ? engines : engines.filter((e) => !e.isPrimitive)
    const excludedPrimitives = engines.filter((e) => e.isPrimitive).map((e) => e.engine)

    const evaluateProfile = (profileWeights) =>
      rankedPool
        .map((e) => {
          let total = 0
          for (const [k, w] of Object.entries(profileWeights)) {
            total += (e.norm[k] || 0) * w
          }
          return {
            engine: e.engine,
            version: e.version,
            tag: e.tag,
            score: Number(total.toFixed(1)),
            opsPerSec: e.opsPerSec,
            hardCalls: e.hardCalls,
            nodeBytes: e.nodeBytes,
            tickAllocBytes: e.tickAllocBytes,
            leakBytes: e.leakBytes,
            diamondScoreUs: e.diamondScoreUs,
            norm: e.norm,
          }
        })
        .sort((a, b) => b.score - a.score)

    const scenarios = SCENARIOS.map((sc) => ({
      id: sc.id,
      title: `Сценарий ${sc.title}`,
      description: sc.description,
      desktopTop5: evaluateProfile(sc.weights.desktop).slice(0, 5),
      mobileTop5: evaluateProfile(sc.weights.mobile).slice(0, 5),
      weights: sc.weights,
    }))

    return {
      generatedAt: new Date().toISOString(),
      includePrimitives: INCLUDE_PRIMITIVES,
      excludedPrimitives,
      sources: {
        colliderTimestamp: colliderData.timestamp,
        memoryTimestamp: memoryData.timestamp,
        diamondTimestamp: diamondData.timestamp,
      },
      engines,
      scenarios,
    }
  }, 'advisor:report')

  flagIcon = (val) => (val ? '✅' : '—')

  // Вычисляемый узел генерации README.md
  readmeMarkdown = this.engine.computed(() => {
    const report = this.report.value
    if (!report) return null

    const versionByEngine = new Map(report.engines.map((e) => [e.engine, e.version]))

    const archTableHeader = [
      '| Движок | `isolation` | `ergonomics` | Почему выставлены именно такие значения |',
      '| :--- | :---: | :---: | :--- |',
    ].join('\n')

    const archTableRows = Object.entries(ARCH_TRAITS)
      .sort((a, b) => b[1].isolation + b[1].ergonomics - (a[1].isolation + a[1].ergonomics))
      .map(([name, t]) => {
        const ver = versionByEngine.get(name)
        const verBadge = ver ? ` \`${ver}\`` : ''
        return `| **${name}**${verBadge} | **\`${t.isolation}%\`** (${t.isolationFraction}) | **\`${t.ergonomics}%\`** (${t.ergonomicsFraction}) | ${t.rationale} |`
      })
      .join('\n')

    const renderScenarioMd = (sc) => {
      const rows = Array.from({ length: 5 }, (_, idx) => idx)
        .map((idx) => {
          const d = sc.desktopTop5.at(idx)
          const m = sc.mobileTop5.at(idx)
          const dStr = `**${d.engine}** \`${d.version}\` (**${d.score}**) — \`${d.opsPerSec} ops/s\`, \`${d.nodeBytes} B/node\``
          const mStr = `**${m.engine}** \`${m.version}\` (**${m.score}**) — \`${m.nodeBytes} B/node\`, \`${m.tickAllocBytes} B/tick\``
          return `| **#${idx + 1}** | ${dStr} | ${mStr} |`
        })
        .join('\n')

      return `### ${sc.title}\n\n${sc.description}\n\n| Место | 💻 Desktop / Laptop (стандартный ПК) | 📱 Mobile / Low-RAM (жёсткий лимит памяти) |\n| :---: | :--- | :--- |\n${rows}`
    }

    const capabilitiesTableHeader = [
      '| Движок | `isolation` (%) | Scoped Container | No Global Singletons | Snapshot / Hydration | Cascade Dispose | `ergonomics` (%) | Built-in DI | Custom `equals` | Sync Batching | Async Resource | Deep Proxy |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    ].join('\n')

    const capabilitiesTableRows = Object.entries(ARCH_TRAITS)
      .sort((a, b) => b[1].isolation + b[1].ergonomics - (a[1].isolation + a[1].ergonomics))
      .map(([name, t]) => {
        const iso = t.isolationFlags
        const erg = t.ergonomicsFlags
        return [
          `| **${name}**`,
          `\`${t.isolation}%\``,
          this.flagIcon(iso.scopedContainer),
          this.flagIcon(iso.noGlobalSingletons),
          this.flagIcon(iso.snapshotHydration),
          this.flagIcon(iso.cascadeDispose),
          `\`${t.ergonomics}%\``,
          this.flagIcon(erg.builtInDi),
          this.flagIcon(erg.customEquals),
          this.flagIcon(erg.batchingSupport),
          this.flagIcon(erg.asyncPrimitive),
          `${this.flagIcon(erg.deepReactive)} |`,
        ].join(' | ')
      })
      .join('\n')

    const weightsTableHeader = [
      '| Сценарий | Профиль | `speed` | `frame` | `smartGraph` | `nodeMem` | `tickMem` | `leak` | `isolation` | `ergonomics` |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    ].join('\n')

    const weightsTableRows = SCENARIOS.map((sc) => {
      const d = sc.weights.desktop
      const m = sc.weights.mobile
      return `| **${sc.title}** | 💻 / 📱 | \`${d.speed.toFixed(2)}\` / \`${m.speed.toFixed(2)}\` | \`${d.frame.toFixed(2)}\` / \`${m.frame.toFixed(2)}\` | \`${d.smartGraph.toFixed(2)}\` / \`${m.smartGraph.toFixed(2)}\` | \`${d.nodeMem.toFixed(2)}\` / \`${m.nodeMem.toFixed(2)}\` | \`${d.tickMem.toFixed(2)}\` / \`${m.tickMem.toFixed(2)}\` | \`${d.leak.toFixed(2)}\` / \`${m.leak.toFixed(2)}\` | \`${d.isolation.toFixed(2)}\` / \`${m.isolation.toFixed(2)}\` | \`${d.ergonomics.toFixed(2)}\` / \`${m.ergonomics.toFixed(2)}\` |`
    }).join('\n')

    const scopeNote = report.includePrimitives
      ? `> **Режим рейтинга:** в топы включены все участники, включая низкоуровневые сигнальные примитивы (\`${report.excludedPrimitives.join('`, `')}\`). Чтобы оставить только полноценные реактивные движки, запустите \`npm run build\`.`
      : `> **Примечание по составу топов:** в сценарные таблицы и итоговые диаграммы включены только **полноценные реактивные движки** (с поддержкой DI, скоупов/жизненного цикла, батчинга или глубокой реактивности). Низкоуровневые сигнальные примитивы (\`${report.excludedPrimitives.join('`, `')}\`) исключены из топов, так как представляют собой базовые строительные блоки без прикладного стека (при необходимости их можно включить флагом \`INCLUDE_PRIMITIVES=true npm run build\`).`


    return `# reactive-matrix-advisor

![Reactive Matrix Advisor](./results/matrix-report-mobile.png)

Практический матричный анализатор для выбора реактивного движка под реальные продуктовые сценарии (для **Desktop / Laptop** и **Mobile / Low-RAM**), объединяющий физические замеры двух изолированных стендов и чек-лист архитектурных возможностей API:
1. **Вычислительный коллайдер:** [\`mol-collider-benchmark\`](https://github.com/pravosleva/mol-collider-benchmark) (\`${report.sources.colliderTimestamp}\`)
2. **Коллайдер памяти и GC:** [\`reactive-memory-benchmark\`](https://github.com/pravosleva/reactive-memory-benchmark) (\`${report.sources.memoryTimestamp}\`)
3. **Коллайдер одиночного кадра:** [\`reactive-diamond-benchmark\`](https://github.com/pravosleva/reactive-diamond-benchmark)  (\`${report.sources.diamondTimestamp}\`)

${scopeNote}

## 1. Матрица рекомендаций по сценариям (Топ-5)

${report.scenarios.map(renderScenarioMd).join('\n\n')}

## 2. Как оцениваются архитектурные свойства движка (\`isolation\` и \`ergonomics\`)

Помимо физических замеров CPU и памяти из первых двух бенчмарков, матрица учитывает наличие готовых архитектурных механизмов «из коробки» (по прозрачной бинарной шкале: \`✅\` = \`1\`, \`—\` = \`0\`).

* **\`isolation\` (4 признака × 25% = 100%):** \`Scoped Container\`, \`No Global Singletons\`, \`Snapshot / Hydration\`, \`Cascade Dispose\`.
* **\`ergonomics\` (5 признаков × 20% = 100%):** \`Built-in DI\`, \`Custom equals\`, \`Batching Support\`, \`Async Resource\`, \`Deep Proxy\`.

${archTableHeader}
${archTableRows}

## 3. Прозрачный чек-лист возможностей API (\`isolation\` и \`ergonomics\`)

Оценки \`isolation\` (4 признака × 25%) и \`ergonomics\` (5 признаков × 20%) вычисляются автоматически из бинарной матрицы признаков (\`1\` — есть из коробки в ядре/адаптере, \`0\` — отсутствует):

${capabilitiesTableHeader}
${capabilitiesTableRows}

## 4. Веса критериев по сценариям (\`Desktop\` / \`Mobile\`)

В каждом профиле сумма всех 8 весов равна \`1.00\` (\`100%\`). В профиле **Mobile / Low-RAM** приоритет смещается в сторону минимального веса узла (\`nodeMem\`), низкого давления на сборщик мусора (\`tickMem\`) и отсутствия утечек (\`leak\`):

${weightsTableHeader}
${weightsTableRows}

## 5. Как обновить отчёт

\`\`\`bash
cp .env.example .env
npm run build
\`\`\`
`
  }, 'advisor:readmeMarkdown')
}

// ============================================================================
// Точка входа: ожидаем завершения подгрузки обоих ресурсов через engine.when()
// ============================================================================
const engine = new ReactiveEngine({ logger: { isEnabled: false } })
const advisor = engine.inject(MatrixAdvisorService)

try {
  await engine.when(
    () =>
      !advisor.colliderResource.value.loading &&
      !advisor.memoryResource.value.loading &&
      !advisor.diamondResource.value.loading,
    { timeoutMs: 15000 }
  )
  if (advisor.diamondResource.value.error) throw advisor.diamondResource.value.error

  if (advisor.colliderResource.value.error) throw advisor.colliderResource.value.error
  
  if (advisor.memoryResource.value.error) throw advisor.memoryResource.value.error

  const resultsDir = new URL('./results/', import.meta.url)
  fs.mkdirSync(resultsDir, { recursive: true })
  fs.writeFileSync(
    new URL('./matrix-report.json', resultsDir),
    JSON.stringify(advisor.report.value, null, 2)
  )
  fs.writeFileSync(new URL('./README.md', import.meta.url), advisor.readmeMarkdown.value)

  console.log('✅ Отчёт ./results/matrix-report.json и ./README.md успешно сгенерированы!')
  process.exit(0)
} catch (err) {
  console.error('❌ Ошибка генерации отчёта:', err)
  process.exit(1)
}
