import {
  ItemRecordFlags,
  ItemRecordReader,
  type ItemIdentity,
  type ItemUnit,
  type ItemViewer,
} from '../Stats/ItemRecord.js';
import { ItemStatOps } from '../Stats/ItemStatOps.js';
import {
  ItemStatListFlags,
  ItemStatReader,
  ItemStatView,
  sortByKey,
} from '../Stats/ItemStatReader.js';
import type { Unit } from '../Stats/Unit.js';
import { SocketStatSynthesis } from '../Stats/SocketStatSynthesis.js';
import type { ItemProperty } from '../Stats/PropertyApplier.js';
import { ArgumentNullException, Int32, isNullOrEmpty } from '../Types.js';
import { ItemTable } from '../Tables/ItemTable.js';
import { ItemInventoryColor } from '../Tables/ItemInventoryColor.js';
import { ItemInventoryGraphics } from '../Tables/ItemInventoryGraphics.js';
import { ItemTypeTree } from '../Tables/ItemTypeTree.js';
import { D2DataFiles } from '../Tables/TxtDataProviders.js';
import { GameVariant, type ResurrectedTextOptions } from '../Data/GameVariant.js';
import {
  ItemTooltipColor,
  ItemTooltipComposer,
  ItemTooltipKind,
  ItemTooltipLine,
  ItemTooltipSection,
  type ItemTooltipContext,
} from './ItemTooltip.js';
import { RecordSections, SectionTables } from './RecordSections.js';
import { EquipRequirements } from './EquipRequirements.js';
import { RequiredLevelCalculator } from './RequiredLevelCalculator.js';
import { SetTable, type SetItemRecord } from '../Tables/SetTable.js';
import { MagicAffixTable } from '../Tables/MagicAffixTable.js';
import { PropertiesTable } from '../Tables/PropertiesTable.js';
import {
  RolledRangeReconstructor,
  isPackedStat,
  type ItemRollRanges,
  type RolledStatRange,
} from '../Stats/RolledRangeReconstructor.js';
import type { ItemMergedStats, MergedStat, MergedStatsOptions } from '../Stats/MergedStats.js';
import type { ItemDamage } from './ItemDamage.js';
import { SetItemTooltipBuilder, popCount, type SetItemTooltipInput } from './SetItemTooltip.js';
import { NotSupportedException } from '../Types.js';

/**
 * pItemData item location 1, the body. See `Unit.location`.
 *
 * A body item's grid type is INVENTORY_PlaceItemInGrid's `(bodyLoc >= 11) ? 4 : 3` (0x63b1e2), and
 * 11/12 are the alternate weapon set (0x55f240) — which is what makes OWNED and WORN disagree.
 */
const LocationEquipped = 1;

/** dwQualityNo 5. Compared as a number, matching every other quality test in the port. */
const QualitySet = 5;

/** armorclass. The one stat whose reconstructed span includes a rolled BASE. */
const StatDefense = 31;

/**
 * The mask's two refusals, 0x62a446. 0x4000 has no name in `ItemRecordFlags` — `SocketStatSynthesis`
 * spells it the same way for the recalc loop's identical pair.
 */
const BrokenOrUnequippable = ItemRecordFlags.Broken | 0x4000;

/**
 * INVENTORY_PlaceItemInGrid 0x63b1e2: `cmp bodyLoc, 0Bh / setnl cl / add cl, 3`, so a body item is
 * grid type 3 except on the alternate weapon set, which is 4.
 */
function gridTypeOfBodyItem(bodyLocation: number): number {
  return bodyLocation >= 11 ? 4 : 3;
}

/**
 * Whether a location can hold a piece GetSetItem would find. It walks the viewer's inventory and
 * takes pages 0 / 3 / 4 / 0xFF (0x4867b3-0x4867bf), which excludes the TRADE page; ground and store
 * are not in that chain at all. The location-to-page mapping is by name rather than traced, so only
 * these three obvious exclusions are made — the rest fall through as owned, which affects the piece
 * list's colour and never a bonus tier.
 */
/**
 * GetSetItem's non-set tests: identified (0x4867a2) and on a page it walks (0x4867b3-0x4867bf).
 * Quality and the setitems lookup are the caller's part.
 */
function isOwned(unit: Unit): boolean {
  return (unit.itemFlags & ItemRecordFlags.Identified) !== 0 && onAnOwningPage(unit.location);
}

/**
 * What ITEMS_GetEquippedSetItemsMask counts: grid type 3 (0x62a3f0), which for a body item is
 * `bodyLoc < 11` (0x63b1e2), and neither refused flag (0x62a446).
 */
function isWorn(unit: Unit): boolean {
  return (
    unit.location === LocationEquipped &&
    gridTypeOfBodyItem(unit.x) === 3 &&
    (unit.itemFlags & BrokenOrUnequippable) === 0
  );
}

function onAnOwningPage(location: number): boolean {
  const Ground = 0;
  const Store = 4;
  const Trade = 5;

  return location !== Ground && location !== Store && location !== Trade;
}

/**
 * What a render does with the item's socket fillers.
 *
 * `merged` is what the game draws. `excluded` renders the item as if nothing were socketed, so a
 * caller can show what the base is worth on its own. `separated` moves the fillers into one block
 * each below the item, carrying `ItemTooltipSection.SocketContribution`; the game draws neither.
 */
export type SocketMode = 'merged' | 'excluded' | 'separated';

/**
 * Turns on the rolled-range annotation and carries how it is written. Null or absent — the default
 * — leaves it off, which is what keeps an ordinary render byte-identical to the game.
 */
export interface RangeDisplay {
  /**
   * How a span is written. Absent uses `defaultRangeAnnotation`, which gives ` [5-15]`. Return null
   * or empty to suppress ONE span, which is how you show ranges for some stats and not others.
   */
  format?: (ranges: readonly RolledStatRange[]) => string | null;

  /**
   * The `ItemTooltipColor` to paint it, or -1 to inherit the line's. Defaults to the game's grey
   * rather than -1: a range is an annotation the game never draws, and inheriting the stat line's
   * blue made it read as part of the line.
   */
  color?: number;
}

/** Per-render knobs. Everything else is unit state and comes off the record. */
export interface TooltipOptions {
  /**
   * GetDificulity() (0x48cb38) — the one input that is game state rather than unit state. Only a
   * quest item with questdiffcheck set reads it.
   */
  difficulty?: number;

  /**
   * Diablo II: Resurrected only: whether the game has desecrated (terror) zones enabled. The
   * Worldstone Shards' UsageConditionCalc reads it with `difficulty`, and a failed condition
   * reddens the name.
   */
  desecratedZonesEnabled?: boolean;

  /**
   * 0 outside a shop. 1-9 add the transaction-cost line, and any non-zero value suppresses both
   * usage lines (0x48d082 tests for exactly zero).
   */
  shopMode?: number;

  /**
   * Non-null annotates each stat line with the span it could have rolled within — the same numbers
   * `ranges` returns, written inline. The game has no such mode, so this makes the output
   * deliberately NOT byte-identical.
   *
   * Only lines that display one stat are annotated: every modifier, plus the Defense line.
   */
  ranges?: RangeDisplay | null;

  /** What the render does with the socket fillers. Defaults to `'merged'`. */
  sockets?: SocketMode;

  /**
   * Appends ` [ilvl 67]` after the item's name, in the same grey a range annotation uses.
   *
   * The game draws no such line, so this is off by default. Silently absent when the record carries
   * no level: `itemLevel` is optional and -1 means absent, and the property handlers that need one
   * report themselves through `ItemRollRanges.itemLevelDependent` rather than guessing.
   */
  showItemLevel?: boolean;

  /**
   * The CLIENT PLAYER, when that is a different unit from the viewer — i.e. a mercenary's panel.
   * Almost every caller leaves this unset.
   *
   * The game reads two units. Requirements, the class restriction, block chance and the smite gate
   * all use LoadItemDesc's own unit (0x48dee0), which on a merc panel IS the merc. But
   * INV_FormatAttackSpeedText ignores it and calls GetPlayerUnit_0 (0x463de0) twice — once for the
   * frame lookup at 0x486201 and once for the speed bucket's class offset at 0x486250 — so a
   * merc's weapon is timed against the CHARACTER. That is not a quirk we can derive: it needs the
   * second unit.
   *
   * Unset means "same as the viewer", which is correct everywhere else.
   */
  clientPlayer?: Unit | null;
}

/** A rendered tooltip. The lines are in DISPLAY order, top row first. */
export interface Tooltip {
  /** Which of the game's tooltip builders produced this. */
  readonly kind: ItemTooltipKind;

  readonly lines: readonly ItemTooltipLine[];

  /**
   * The plain text, newline separated. Markers a section writer embedded in its own text
   * survive — the game embeds those too.
   */
  readonly text: string;

  /**
   * The text with the per-line U+00FF 'c' N colour markers the game paints with. Both forms spend
   * the same 1023-character budget, so a long tooltip truncates where the game truncates.
   */
  readonly coloredText: string;
}

/**
 * The item's modifiers grouped by where they come from. See `breakdown` for why this is not a
 * fidelity feature.
 */
export interface TooltipBreakdown {
  /** The base array — what every copy of this item type carries. */
  readonly base: readonly ItemTooltipLine[];
  /** The item's own affixes, unique/set mods and runeword, sockets excluded. */
  readonly magic: readonly ItemTooltipLine[];
  /** What the socket fillers add. */
  readonly sockets: readonly ItemTooltipLine[];
  /** Earned set tiers only. Unearned tiers are excluded, as the game excludes them. */
  readonly setBonuses: readonly ItemTooltipLine[];
}

/** What an item demands of a wearer, and whether this viewer meets it. */
export interface ItemRequirements {
  /** items.txt reqstr, folded with stat 91 and the ethereal discount. 0 means none. */
  readonly strength: number;
  /** items.txt reqdex, the same way. 0 means none. */
  readonly dexterity: number;
  /**
   * The required level. Viewer-dependent: a classic unique shows none to a non-expansion viewer
   * (0x62b877), and a class-restricted affix charges its own class `classlevelreq` instead of
   * `levelreq`.
   */
  readonly level: number;
  /**
   * The character class id an item type is restricted to, or the variant's "none" value:
   * EquipRequirements.NoClassRestriction (7) on 1.14d, ResurrectedNoClassRestriction (8) on D2R,
   * where 7 is the Warlock.
   */
  readonly classRestriction: number;
  readonly metStrength: boolean;
  readonly metDexterity: boolean;
  readonly metLevel: boolean;
  readonly metClass: boolean;

  /** True when the viewer satisfies all four. */
  readonly allMet: boolean;
}

/** How an item's inventory sprite is painted. */
export interface ItemAppearance {
  /**
   * The inventory sprite name, without extension — a renderer fetches `image + '.dc6'`. NOT the
   * item code: exceptional and elite tiers collapse to the base tier, set and unique items get
   * their own art, and rings/amulets/jewels/charms carry a 1-based variant suffix.
   */
  readonly image: string;

  /**
   * The palette-shift index, 0-20, or -1 for none. 0 is `whit` and 20 is `bwht`; the codes are
   * colors.txt row order.
   */
  readonly color: number;

  /**
   * items.txt InvTrans — which transform table the shift indexes, NOT a colour. Zero on most
   * items, and that is what stops them being tinted at all, so a renderer gates on this rather
   * than on `color` alone.
   */
  readonly invTrans: number;

  /** True when there is a shift to apply and a table to apply it to. */
  readonly isTinted: boolean;
}

interface Composed {
  sections: RecordSections;
  composer: ItemTooltipComposer;
  context: ItemTooltipContext;
  kind: ItemTooltipKind;
  modifierStats: Map<number, number>;
  identity: ItemIdentity;
  viewer: ItemViewer | null;
  stats: Map<number, number>;
}

/**
 * The item's own affixes with the fillers left out. NOT `ItemStatView.itemOnly()`, which requires
 * STATLIST_EXTENDED *or* MAGIC and so drags the base array in with it.
 */
function itemOwnMods(): ItemStatView {
  const view = ItemStatView.modifiers();
  view.includeSockets = false;
  return view;
}

/**
 * Only what the fillers contribute. No view expresses this — ItemStatView can drop socket groups
 * but not keep only them — so it is the union of each filler viewed as an item in its own right,
 * which is what self-similarity makes correct.
 */
/**
 * Merges `from` into `into`, wrapping like the game's int32 sums, and RE-SORTS. C#'s
 * SortedDictionary reorders on insert; a Map keeps insertion order, so without the sort the two
 * views hold the same pairs in a different order.
 */
function addInto(
  into: Map<number, number>,
  from: ReadonlyMap<number, number>,
): Map<number, number> {
  for (const [key, value] of from) {
    const existing = into.get(key);
    into.set(key, existing === undefined ? value : Int32.of(existing + value));
  }

  return sortByKey(into);
}

function socketContributions(item: Unit, synthesis: SocketStatSynthesis): Map<number, number> {
  const merged = new Map<number, number>();

  for (const socket of item.items) {
    for (const [key, value] of ItemStatReader.reconstructView(socket, ItemStatView.modifiers())) {
      const existing = merged.get(key);
      // Int32.of, like every other accumulation site: the game stores stats as int32 and its
      // sums wrap. Without it two fillers summing past 2^31 diverge from C#'s int arithmetic —
      // the repo's own adversarial corpus already ships a record that triggers it.
      merged.set(key, existing === undefined ? value : Int32.of(existing + value));
    }
  }

  // Same reason as in compose: a captured gem or rune has no chain of its own.
  for (const [key, value] of synthesis.contributions(item)) {
    const existing = merged.get(key);
    merged.set(key, existing === undefined ? value : Int32.of(existing + value));
  }

  return sortByKey(merged);
}

/**
 * Mirrors the `ArgumentNullException` guards on the C# entry points. Without it a null unit
 * surfaces as a `TypeError` from wherever the first field access happens to land — a different
 * error type, thrown from a less useful place.
 */
function requireUnit(unit: Unit, name: string): void {
  if (unit === null || unit === undefined) {
    throw new ArgumentNullException(name);
  }
}

/**
 * The way in. Holds the parsed game tables — building them is the expensive part, so make one and
 * keep it. It is immutable once constructed and safe to share.
 */
export class TooltipEngine {
  private static embeddedInstance: TooltipEngine | null = null;
  private static readonly variantInstances = new Map<GameVariant, TooltipEngine>();

  /**
   * The parsed game tables, for lookups this library does not do for you. Read-only:
   * `data.weapons.getString(row, 'invfile')` and friends.
   *
   * The tables are public; the ENGINE is not. What builds a tooltip out of them — RecordSections,
   * the composer, the description generator — stays unexported, because those shapes exist to
   * mirror the disassembly rather than to be consumed.
   */
  readonly data: D2DataFiles;

  /** weapons + armor + misc as one classId-indexed table, the way the game compiles them. */
  readonly items: ItemTable;

  /** The itemtypes Equiv1/Equiv2 closure, for `isOfType` questions. */
  readonly types: ItemTypeTree;

  /**
   * sets.txt and setitems.txt, linked the way TXT_AllocTxt_setitems links them (0x63668d). This is
   * what tells a caller which pieces a set has, and in which order, so it can fill in
   * `SetItemTooltipInput.ownedSetItemIds`.
   */
  readonly sets: SetTable;

  // Built once with the tables, not per call: GemTable's constructor walks every gems row against
  // every item code, so rebuilding it on each appearance() was tens of thousands of comparisons
  // for one lookup.
  private readonly colors: ItemInventoryColor;
  private readonly graphics: ItemInventoryGraphics;
  private readonly requirementsTable: EquipRequirements;
  private readonly level: RequiredLevelCalculator;
  private readonly socketStats: SocketStatSynthesis;
  private readonly rangesReconstructor: RolledRangeReconstructor;

  // Every render composes through RecordSections, whose tables were rebuilt per call: ~0.75ms of
  // a weapon's damage(), nearly all of it PropertiesTable and GemTable.
  private sectionTablesCache: SectionTables | null = null;

  private get sectionTables(): SectionTables {
    return (this.sectionTablesCache ??= new SectionTables(this.data, this.items, this.types));
  }

  private constructor(data: D2DataFiles) {
    this.data = data;
    this.items = new ItemTable(data.weapons, data.armor, data.misc);
    this.types = new ItemTypeTree(data.itemTypes);
    this.sets = new SetTable(data.sets, data.setItems, data.strings);

    // Here as well as in SetItemTooltipBuilder, or ranges' set-bonus fold depended on whether a set
    // item had been rendered first.
    const properties = new PropertiesTable(data.properties, data.itemStatCost);
    this.sets.resolvePropertyCodesWith(code => properties.rowForCode(code));
    this.colors = new ItemInventoryColor(data, this.items, this.types);
    this.graphics = new ItemInventoryGraphics(data, this.items, this.types);
    this.requirementsTable = new EquipRequirements(data, this.items);
    this.level = new RequiredLevelCalculator(data, this.items);
    this.socketStats = new SocketStatSynthesis(data, this.items, this.types);
    this.rangesReconstructor = new RolledRangeReconstructor(
      data,
      this.items,
      this.types,
      new MagicAffixTable(data),
      this.sets,
    );
  }

  /** The tables shipped inside this package. Built once, then reused. */
  static get embedded(): TooltipEngine {
    TooltipEngine.embeddedInstance ??= new TooltipEngine(D2DataFiles.load());
    return TooltipEngine.embeddedInstance;
  }

  /**
   * The embedded tables for `variant`, built once and reused. The D2R variants use HD English
   * strings; pass `options` for another set, which builds a NEW engine that is not cached — keep
   * it.
   */
  static forVariant(
    variant: GameVariant,
    options: ResurrectedTextOptions | null = null,
  ): TooltipEngine {
    if (variant === GameVariant.Lod114d) {
      return TooltipEngine.embedded;
    }

    if (variant !== GameVariant.Resurrected && variant !== GameVariant.ReignOfTheWarlock) {
      throw new Error('variant');
    }

    if (options !== null) {
      return new TooltipEngine(D2DataFiles.loadEmbedded(variant, options));
    }

    let engine = TooltipEngine.variantInstances.get(variant);
    if (engine === undefined) {
      engine = new TooltipEngine(D2DataFiles.loadEmbedded(variant));
      TooltipEngine.variantInstances.set(variant, engine);
    }

    return engine;
  }

  /** Which game this engine renders for. */
  get variant(): GameVariant {
    return this.data.variant;
  }

  /**
   * Tables read from an MPQ extraction instead of the embedded copy — the counterpart to C#'s
   * `FromFiles`. Reads from disk, so it is Node-only; `fromData` is the portable form.
   */
  static fromFiles(
    excelDirectory: string,
    localeDirectory: string,
    globalDirectory: string | null = null,
  ): TooltipEngine {
    return new TooltipEngine(D2DataFiles.load(excelDirectory, localeDirectory, globalDirectory));
  }

  /**
   * An engine over tables you already hold. This is the one that works in a browser: build a
   * `D2DataFiles` however you like — fetched bytes, a bundled archive, a modded extraction — and
   * hand it over. `fromFiles` is just this with a filesystem read in front.
   */
  static fromData(data: D2DataFiles): TooltipEngine {
    if (data === null || data === undefined) {
      throw new ArgumentNullException('data');
    }

    return new TooltipEngine(data);
  }

  /**
   * The tooltip the game would draw for `item`, as seen by `viewer`. A null viewer renders what
   * the engine produces with no player unit — level-scaled lines then scale by zero, which is
   * what the game does too (GetStatUnsignedValue returns 0 for a null unit at 0x625483).
   */
  render(item: Unit, viewer: Unit | null = null, options: TooltipOptions | null = {}): Tooltip {
    requireUnit(item, 'item');

    // A default parameter only fires for `undefined`, so an explicit null would fall straight
    // through to a field access and a TypeError. C# accepts null here (`options ?? Default`).
    options = options ?? {};

    // Separating the fillers means the item's own block must not contain them, which is exactly
    // what includeSockets false already does — they are moved, not dropped.
    const includeSockets = (options.sockets ?? 'merged') === 'merged';

    // Derived from the viewer, never defaulted: an empty input paints every piece red, selects no
    // tier, and suppresses the full-set block, which is gated on isEquipped. A viewer that carries
    // nothing still yields exactly that empty input, and a non-set item exits setStateOf after the
    // location test, so this costs nothing on the common path.
    const set = this.setStateOf(item, viewer);

    const composed = this.compose(item, viewer, options, includeSockets);

    // Installed BEFORE composing, because the annotation is written into each line's text as it is
    // built rather than patched onto the finished list.
    if ((options.ranges ?? null) !== null) {
      this.installRangeAnnotations(composed.composer, item, viewer, options, includeSockets);
    }

    composed.composer.itemLevelSuffix = TooltipEngine.itemLevelSuffixOf(item, options);

    let lines: readonly ItemTooltipLine[];
    switch (composed.kind) {
      case ItemTooltipKind.IdentifiedSetItem:
        lines = this.setItemLines(item, viewer, composed, set);
        break;

      case ItemTooltipKind.Book:
        lines = composed.composer.composeBook(composed.context);
        break;

      default:
        lines = composed.composer.compose(composed.context, composed.modifierStats);
        break;
    }

    if ((options.sockets ?? 'merged') === 'separated') {
      lines = this.withSocketBlocks(item, viewer, options, lines);
    }

    return TooltipEngine.tooltip(composed, lines, TooltipEngine.lengthCapFor(composed.kind));
  }

  /**
   * A set item's tooltip is uncapped; everything else is truncated at the game's buffer size. C#
   * derives this inside `Tooltip`, which has the kind to hand.
   */
  private static lengthCapFor(kind: ItemTooltipKind): number {
    return kind === ItemTooltipKind.IdentifiedSetItem
      ? ItemTooltipComposer.UnlimitedTooltipLength
      : ItemTooltipComposer.MaxTooltipLength;
  }

  /**
   * Appends one block per filler BELOW the item. Lines are in display order, so appending puts them
   * at the bottom, which is where a reader expects "and this is what the gems are doing".
   *
   * This mode MOVES the fillers out of the item's block rather than adding to it, so the selection
   * here has to be the same one `compose` merged.
   */
  private withSocketBlocks(
    item: Unit,
    viewer: Unit | null,
    options: TooltipOptions,
    body: readonly ItemTooltipLine[],
  ): readonly ItemTooltipLine[] {
    const slot = this.socketStats.slotFor(item);
    if (slot < 0) {
      return body;
    }

    const all: ItemTooltipLine[] = [...body];

    for (const filler of item.items) {
      // A gem or rune has no stats of its own and is synthesised from gems.txt. A JEWEL does carry
      // its own — its affixes are captured like any magic item's — and contribution deliberately
      // returns nothing for it rather than counting them twice. Its own modifier view is what
      // belongs in its block.
      let contribution = this.socketStats.contribution(filler, slot);

      const carriesOwnStats = contribution.size === 0;
      if (carriesOwnStats) {
        contribution = ItemStatReader.reconstructView(filler, ItemStatView.modifiers());
      }

      if (contribution.size === 0) {
        continue;
      }

      // The filler's own name, taken from its own render — a socket filler is a unit in its own
      // right, which is what makes this a lookup rather than a special case.
      const asItem = this.compose(filler, viewer, {}, false);
      const name = asItem.sections.getSection(ItemTooltipSection.ItemName);

      if (!isNullOrEmpty(name)) {
        // A blank row between blocks, so three gems do not read as one list. The game never draws
        // this section at all, so there is no append-order budget to spend and no marker to emit —
        // the row is a bare terminator.
        const gap = new ItemTooltipLine();
        gap.text = asItem.sections.lineTerminator ?? '';
        gap.section = ItemTooltipSection.SocketContribution;
        gap.color = ItemTooltipColor.SocketedOrEthereal;
        gap.emitsColorMarker = false;
        all.push(gap);

        const header = new ItemTooltipLine();
        header.text = name;
        header.section = ItemTooltipSection.SocketContribution;
        header.color = ItemTooltipColor.SocketedOrEthereal;
        header.emitsColorMarker = true;
        all.push(header);
      }

      // Described through the same writers as any modifier block, so the text matches what the
      // merged render would have shown — only the selection differs.
      const composer = new ItemTooltipComposer(
        asItem.sections,
        asItem.sections.createModifierGenerator(contribution),
      );

      if ((options.ranges ?? null) !== null) {
        // A jewel's spans come from ITS OWN affixes, so it is ranged as the item it is. A gem or
        // rune is ranged from the gems.txt properties it lends the host, even when a server capture
        // carried its list — which in shipped data never roll, so those blocks come out
        // unannotated.
        composer.rangeAnnotation = this.rangedFromGemsTxt(filler)
          ? TooltipEngine.lookup(
              this.rangesReconstructor.reconstruct(
                ItemRecordReader.readIdentity(item),
                null,
                this.socketStats.gemsTxtProperties(filler, slot),
                null,
                false,
              ),
              options,
            )
          : this.buildRangeAnnotation(filler, options);
        composer.rangeColor = options.ranges?.color ?? ItemTooltipColor.SocketedOrEthereal;
      }

      for (const line of composer.composeModifiersOnly(contribution)) {
        line.section = ItemTooltipSection.SocketContribution;
        all.push(line);
      }
    }

    return all;
  }

  /**
   * The default way a span is written: ` [5-15]`, and nothing at all for a stat that could only
   * have taken one value. A single end would read as a range of one.
   */
  /** @internal The C# peer is `internal`; set `rangeAnnotation` to override the format. */
  static defaultRangeAnnotation(ranges: readonly RolledStatRange[]): string | null {
    if (ranges.length === 0) {
      return null;
    }

    const first = ranges[0] as RolledStatRange;

    // Every stat a DescGrp line covers shares the one number the line prints, so their spans agree
    // and repeating them would give "[(2-5)-(2-5)-(2-5)-(2-5)]".
    const identical = ranges.every(
      r => r.displayLow === first.displayLow && r.displayHigh === first.displayHigh,
    );

    if (identical) {
      return first.isRange ? ' [' + TooltipEngine.span(first) + ']' : null;
    }

    // A min-max line prints two numbers, so it gets two spans: "[(1-2)-(3-5)]" reads as "the first
    // number was 1..2, the second 3..5", which is the only honest single string for it. A degenerate
    // half still appears, because dropping it would leave the reader unable to tell which half the
    // surviving span belongs to.
    const anyRange = ranges.some(r => r.isRange);
    return anyRange
      ? ' [' + ranges.map(r => '(' + TooltipEngine.span(r) + ')').join('-') + ']'
      : null;
  }

  /**
   * One span, from the DECODED ends — so a charged skill reads as its charge count rather than as
   * the packed word it is stored in.
   */
  private static span(range: RolledStatRange): string {
    return String(range.displayLow) + '-' + String(range.displayHigh);
  }

  /**
   * Turns the reconstruction into the (layer, statId) lookup the composer wants. Built once per
   * render: the reconstruction applies every property twice, which is not work to repeat per line.
   */
  /**
   * `includeSockets` must match what the LINES being annotated contain. The merged render draws one
   * line holding item plus fillers, so its span is the sum; a body rendered with the fillers
   * excluded — includeSockets false, or the separated mode — draws the item's own value alone and
   * must get the item's own span. Getting this backwards put "Fire Resist +20% [16-30]" on a line
   * whose 20 was the item's half only.
   */
  private buildRangeAnnotation(
    item: Unit,
    options: TooltipOptions,
    includeSockets = true,
    includeBaseDefense = true,
    viewer: Unit | null = null,
  ): (shownStats: readonly number[], layer: number) => string | null {
    const viewerStat = includeBaseDefense ? this.levelScalingStat(viewer) : null;

    const reconstructed =
      includeSockets && includeBaseDefense
        ? this.rangesWith(item, null, viewerStat)
        : this.rangesReconstructor.reconstruct(
            ItemRecordReader.readIdentity(item),
            includeSockets
              ? this.modifiersWithFillers(item)
              : ItemStatReader.reconstructView(item, itemOwnMods()),
            includeSockets ? this.allSocketProperties(item) : null,
            null,
            true,
            includeBaseDefense,
            TooltipEngine.earnedTierStates(item),
            viewerStat,
          );

    return TooltipEngine.lookup(reconstructed, options);
  }

  /**
   * The pair a render needs: the SECTION lookup counts the armour's base roll, because the Defense
   * line draws base plus modifiers, and the MODIFIER lookup does not, because a `+45 Defense` line
   * draws its own contribution alone. Handing both lines one dictionary gave the modifier the
   * section's span.
   */
  /** ` [ilvl N]`, or null when the option is off or the record carries no level. */
  private static itemLevelSuffixOf(item: Unit, options: TooltipOptions): string | null {
    return (options.showItemLevel ?? false) && item.itemLevel >= 0
      ? '[ilvl ' + String(item.itemLevel) + ']'
      : null;
  }

  private installRangeAnnotations(
    composer: ItemTooltipComposer,
    item: Unit,
    viewer: Unit | null,
    options: TooltipOptions,
    includeSockets: boolean,
  ): void {
    composer.rangeAnnotation = this.buildRangeAnnotation(item, options, includeSockets, false);
    composer.sectionRangeAnnotation = this.buildRangeAnnotation(
      item,
      options,
      includeSockets,
      true,
      viewer,
    );
    composer.rangeColor = options.ranges?.color ?? ItemTooltipColor.SocketedOrEthereal;
  }

  /**
   * The unit D2R's Defense line attaches the item to, which re-runs ops 4/5 against it (0x14020c57d)
   * — only a player or monster. The same gate as `compose`.
   */
  private levelScalingStat(viewer: Unit | null): ((statId: number) => number) | null {
    if (!this.data.isResurrected || viewer === null) {
      return null;
    }

    const player = ItemRecordReader.readViewer(viewer);
    return player.unitType === 0 || player.unitType === 1 ? id => player.stat(id) : null;
  }

  /**
   * The set-tier lists that count toward the item's stats: states 165..169 still MAGIC but no longer
   * STATLIST_SET, which ITEMS_RecalculateSetItemSpecificMods 0x14028ab90 clears once the tier is
   * earned.
   */
  private static earnedTierStates(item: Unit): Set<number> {
    const earned = new Set<number>();
    for (const list of item.statsLists) {
      if (
        list.stateNo >= 165 &&
        list.stateNo <= 169 &&
        (list.flags & ItemStatListFlags.Magic) !== 0 &&
        (list.flags & ItemStatListFlags.Set) === 0
      ) {
        earned.add(list.stateNo);
      }
    }

    return earned;
  }

  /**
   * The spans for EVERY filler at once, for the socket bucket of a breakdown — where the lines are
   * the fillers' union rather than one block per filler. A jewel's own affixes are folded in, since
   * those are what rolled.
   */
  private buildSocketRangeAnnotation(
    host: Unit,
    options: TooltipOptions,
  ): (shownStats: readonly number[], layer: number) => string | null {
    const slot = this.socketStats.slotFor(host);
    const properties: ItemProperty[] = [];
    const byKey = new Map<number, RolledStatRange>();

    if (slot >= 0) {
      for (const filler of host.items) {
        // A jewel contributes nothing through gems.txt; its own affixes are the roll.
        if (this.rangedFromGemsTxt(filler)) {
          properties.push(...this.socketStats.gemsTxtProperties(filler, slot));
          continue;
        }

        for (const range of this.ranges(filler).stats) {
          byKey.set(ItemStatReader.packStatKey(range.layer, range.statId), range);
        }
      }
    }

    const gems = this.rangesReconstructor.reconstruct(
      ItemRecordReader.readIdentity(host),
      null,
      properties,
      null,
      false,
    );

    for (const range of gems.stats) {
      byKey.set(ItemStatReader.packStatKey(range.layer, range.statId), range);
    }

    return TooltipEngine.lookupBy(byKey, options);
  }

  /**
   * Turns a reconstruction into the (stats, layer) lookup the composer wants. Built once per render:
   * the reconstruction applies every property twice, which is not work to repeat per line.
   */
  private static lookup(
    reconstructed: ItemRollRanges,
    options: TooltipOptions,
  ): (shownStats: readonly number[], layer: number) => string | null {
    const byKey = new Map<number, RolledStatRange>();
    for (const range of reconstructed.stats) {
      byKey.set(ItemStatReader.packStatKey(range.layer, range.statId), range);
    }

    return TooltipEngine.lookupBy(byKey, options);
  }

  private static lookupBy(
    byKey: Map<number, RolledStatRange>,
    options: TooltipOptions,
  ): (shownStats: readonly number[], layer: number) => string | null {
    const format = options.ranges?.format ?? TooltipEngine.defaultRangeAnnotation;

    return (shownStats, layer) => {
      const found: RolledStatRange[] = [];

      for (const statId of shownStats) {
        const range = byKey.get(ItemStatReader.packStatKey(layer, statId));
        if (range !== undefined) {
          found.push(range);
        }
      }

      // Positions carry the meaning on a multi-stat line, so a PARTIAL answer is worse than none:
      // one span against "Adds 1-4 cold damage" reads as the whole line's, and the reader cannot
      // tell which half it came from. All or nothing.
      return found.length !== shownStats.length || found.length === 0 ? null : format(found);
    };
  }

  /**
   * ITEM_BuildSetItemTooltip 0x48d1d0, for an IDENTIFIED set item — the tooltip LoadItemDesc
   * diverts to at 0x48e432 instead of building the generic one.
   *
   * `set` supplies only what the item's own record cannot: which siblings the viewer is carrying,
   * the two worn masks, whether this piece is equipped, and the full-set stat block. The piece
   * names, their order, the set name, `add func` and the partial-bonus stats are all derived here.
   *
   * Throws when the item is not an identified set item; `render` classifies for you and routes to
   * this automatically.
   *
   * @internal The C# peer is `internal`. Reachable inside the package, absent from the published
   * surface: a caller derives set state by handing `render` a viewer.
   */
  renderSetItem(
    item: Unit,
    set: SetItemTooltipInput,
    viewer: Unit | null = null,
    options: TooltipOptions | null = {},
  ): Tooltip {
    requireUnit(item, 'item');
    if (set === null || set === undefined) {
      throw new ArgumentNullException('set');
    }

    options = options ?? {};

    const includeSockets = (options.sockets ?? 'merged') === 'merged';

    const composed = this.compose(item, viewer, options, includeSockets);

    if (composed.kind !== ItemTooltipKind.IdentifiedSetItem) {
      throw new NotSupportedException(
        'This item is built by ' +
          composed.kind +
          ', not the set-item tooltip path. Call render instead.',
      );
    }

    if ((options.ranges ?? null) !== null) {
      this.installRangeAnnotations(composed.composer, item, viewer, options, includeSockets);
    }

    composed.composer.itemLevelSuffix = TooltipEngine.itemLevelSuffixOf(item, options);

    let lines = this.setItemLines(item, viewer, composed, set);

    if ((options.sockets ?? 'merged') === 'separated') {
      lines = this.withSocketBlocks(item, viewer, options, lines);
    }

    return TooltipEngine.tooltip(composed, lines, ItemTooltipComposer.UnlimitedTooltipLength);
  }

  /**
   * The set-item body, shared by `render` and `renderSetItem` so that both reach it with the option
   * handling already applied.
   */
  private setItemLines(
    item: Unit,
    viewer: Unit | null,
    composed: Composed,
    set: SetItemTooltipInput,
  ): readonly ItemTooltipLine[] {
    const builder = new SetItemTooltipBuilder(this.data, this.sets, this.items, this.types);

    const content = builder.build(
      item,
      composed.identity,
      composed.viewer,
      composed.stats,
      set,
      viewer,
    );

    // GetSetItemsLine returning null returns at 0x48d397 and GetSetsLine at 0x48d3ab, in both
    // cases before a single buffer is appended — the game draws no tooltip at all.
    return content === null
      ? []
      : composed.composer.composeSetItem(composed.context, content, composed.modifierStats);
  }

  /**
   * `maxLength` is the 1023-wide-char cut LoadItemDesc applies at 0x48ed12 — except on the
   * set-item path, which never takes it: ITEM_BuildSetItemTooltip runs from MoveArgumentToEAX
   * (0x48db0b) straight to TEXT_CalcTextDimensions (0x48db1d) over a 2048-WCHAR buffer with no
   * guard.
   */
  private static tooltip(
    composed: Composed,
    lines: readonly ItemTooltipLine[],
    maxLength: number,
  ): Tooltip {
    // DERIVED, not a knob. 0x48ec3f gates the marker on the items.txt `quest` byte of the item's
    // own row (+0x12A) and excludes Wirt's Leg by code (0x48ec52, 'leg '); nothing the caller
    // supplies reaches it.
    // D2R has no such marker: ITEMS_GetFullDescription ends with the name (0x1401d6538).
    const questPrefix =
      !composed.context.isResurrected &&
      composed.context.isQuestItem &&
      !composed.context.isWirtsLeg;
    const composer = composed.composer;

    // D2R grows the result as a D2RString and never cuts it (0x1401d654c); its only limits are per
    // section buffer.
    if (composed.context.isResurrected) {
      maxLength = ItemTooltipComposer.UnlimitedTooltipLength;
    }

    return {
      kind: composed.kind,
      lines,
      get text() {
        return composer.render(lines, questPrefix, maxLength);
      },
      get coloredText() {
        return composer.renderWithColorCodes(
          lines,
          ItemTooltipColor.Marker,
          questPrefix,
          maxLength,
        );
      },
    };
  }

  /**
   * How the item's inventory sprite is tinted. Nothing to do with the tooltip text — this is what
   * paints a set item green or a magic ring blue, and it is here because it is the same tables
   * and the same record.
   */
  appearance(item: Unit): ItemAppearance {
    requireUnit(item, 'item');

    const identity = ItemRecordReader.readIdentity(item);

    // Only socket 0 is consulted, and only when it holds a gem.
    const first = item.items[0];
    const firstSocket = first === undefined ? null : ItemRecordReader.readIdentity(first);

    const color = this.colors.resolve(identity, firstSocket);
    const invTrans = this.colors.invTrans(identity.classId);

    return {
      image: this.graphics.resolve(identity),
      color,
      invTrans,
      isTinted: color >= 0 && invTrans !== 0,
    };
  }

  /**
   * What the item demands of a wearer. The strength and dexterity NUMBERS are the same for
   * everyone — they come from items.txt folded with the item's own stat 91 and the ethereal
   * discount — but the required LEVEL is viewer-dependent, and so is every `met` flag. Pass the
   * viewer to get both; omit it and the numbers are still right while the flags read as unmet,
   * because a null unit's stats read as 0 (0x625483).
   */
  requirements(item: Unit, viewer: Unit | null = null): ItemRequirements {
    requireUnit(item, 'item');

    const identity = ItemRecordReader.readIdentity(item);
    const player = viewer === null ? null : ItemRecordReader.readViewer(viewer);

    // The same fold compose gives the drawn requirement lines: a captured gem or rune has no chain
    // of its own, so Hel's `ease` exists only as its gems.txt synthesis.
    const stats = addInto(
      ItemStatReader.reconstructView(item, ItemStatView.equipped()),
      this.socketStats.contributions(item),
    );
    const baseStats = ItemStatReader.reconstructView(item, ItemStatView.baseOnly());
    ItemStatOps.resolve(stats, baseStats, this.data.itemStatCost);

    const sockets = ItemStatReader.readSockets(item);
    const socketUnits = ItemRecordReader.readSocketUnits(item);

    const metStrength = this.requirementsTable.metStrength(identity, player, stats);
    const metDexterity = this.requirementsTable.metDexterity(identity, player, stats);
    const metLevel = this.requirementsTable.metLevel(identity, player, stats, socketUnits, sockets);
    const metClass = this.requirementsTable.metClass(identity, player);

    return {
      strength: this.requirementsTable.requirement(identity, 'reqstr', stats, player),
      dexterity: this.requirementsTable.requirement(identity, 'reqdex', stats, player),
      level: this.level.calculate(identity, player, stats, socketUnits, sockets),
      classRestriction: this.requirementsTable.classRestriction(identity),
      metStrength,
      metDexterity,
      metLevel,
      metClass,
      allMet: metStrength && metDexterity && metLevel && metClass,
    };
  }

  /**
   * Every classId whose `type` or `type2` is `typeCode` or anything under it — ask for `swor` and
   * get every sword, including the exceptional and elite tiers and the class-specific sword types
   * that chain up to it.
   *
   * This is the descending counterpart to the ascending question the engine itself asks: both go
   * through the same Equiv1/Equiv2 closure, so membership here and `isOfType` cannot disagree.
   */
  classIdsOfType(typeCode: string): number[] {
    const found: number[] = [];

    const query = this.types.row(typeCode);
    if (query < 0) {
      return found;
    }

    for (let classId = 0; classId < this.items.rowCount; ++classId) {
      if (
        this.types.isOfType(
          this.types.row(this.items.primaryTypeCode(classId)),
          this.types.row(this.items.secondaryTypeCode(classId)),
          query,
        )
      ) {
        found.push(classId);
      }
    }

    return found;
  }

  /**
   * The set state a viewer implies, so a caller never assembles bit masks by hand. Two passes with
   * DIFFERENT predicates, which is the whole reason this belongs in the library:
   *
   * OWNED — colours the piece list. GetSetItem 0x486770 accepts inventory grid types 1, 3 AND 4
   * (0x4867d4), so a piece on the alternate weapon set still counts and draws green.
   *
   * WORN — drives the bonus tiers. ITEMS_GetEquippedSetItemsMask requires grid type 3 alone
   * (0x62a3f0), so a swapped piece lights no bit. The bit is the piece's setitems slot (0x62a474),
   * not its body location.
   *
   * Anything carried but NOT equipped is treated as a plain carried grid, i.e. owned. Which
   * locations the game stamps as type 1 is UNTRACED, so a producer that puts stash or cube contents
   * in `items` gets them counted as owned; that affects the piece list's colour only, never a tier.
   *
   * @internal The C# peer is `internal`. Reachable inside the package, absent from the published
   * surface: a caller derives set state by handing `render` a viewer.
   */
  setStateOf(item: Unit, viewer: Unit | null): SetItemTooltipInput {
    requireUnit(item, 'item');

    const input: SetItemTooltipInput = { isEquipped: item.location === LocationEquipped };

    const self = item.quality === QualitySet ? this.sets.pieceAt(item.fileIndex) : null;

    if (self === null || viewer === null) {
      return input;
    }

    const owned: number[] = [];
    let worn = 0;

    for (const carried of this.carriedSetPieces(viewer)) {
      if (carried.piece.setId !== self.setId) {
        continue;
      }

      if (carried.owned) {
        owned.push(carried.unit.fileIndex);
      }

      if (carried.worn) {
        worn |= 1 << carried.piece.slot;
      }
    }

    // The hovered piece's own bit comes from the ITEM, not from the list. Nothing obliges a caller
    // to repeat the hovered item inside the viewer's items — "what else the player is carrying" is
    // the natural reading of a list passed ALONGSIDE the item — and taking the bit only from the
    // list silently dropped a tier when they did not. OR is idempotent, so listing it changes
    // nothing.
    if (self.slot >= 0 && isWorn(item)) {
      worn |= 1 << self.slot;
    }

    if (!owned.includes(item.fileIndex) && isOwned(item)) {
      owned.push(item.fileIndex);
    }

    input.ownedSetItemIds = owned;
    input.wornMaskIncludingSelf = worn;

    // Now a genuine inverse: self's bit is set above whenever it is worn, so clearing it here is
    // the only difference between the two masks, by construction.
    input.wornMaskExcludingSelf = self.slot >= 0 ? worn & ~(1 << self.slot) : worn;

    return input;
  }

  /**
   * Set ids the viewer wears at least two pieces of — the point `add func` 2 lights its first tier
   * (0x4e65b2 gives N worn pieces tiers 0..N-2). Uses the WORN predicate, not the owned one: a
   * piece on the alternate weapon set grants no bonus, so it must not raise the count.
   *
   * @internal The C# peer is `internal`. Reachable inside the package, absent from the published
   * surface: a caller derives set state by handing `render` a viewer.
   */
  earnedSetIdsOf(viewer: Unit | null): number[] {
    // A MASK per set, not a count. The game ORs `1 << slot` (0x62a474), so two copies of the same
    // piece light one bit and count once — and two rings is not a hypothetical: both Cathan's Seal
    // and Angelic Halo are `rin`, and a character has two ring slots. Counting units instead would
    // earn a tier off a single duplicated piece and put set-bonus spans on an item that has none.
    const wornPerSet = new Map<number, number>();

    if (viewer !== null) {
      for (const carried of this.carriedSetPieces(viewer)) {
        if (carried.worn) {
          const setId = carried.piece.setId;
          wornPerSet.set(setId, (wornPerSet.get(setId) ?? 0) | (1 << carried.piece.slot));
        }
      }
    }

    const earned: number[] = [];
    for (const [setId, mask] of wornPerSet) {
      if (popCount(mask) >= 2) {
        earned.push(setId);
      }
    }

    earned.sort((a, b) => a - b);
    return earned;
  }

  /**
   * One carried set piece, with the OWNED / WORN distinction already made. Both derivations walk
   * the viewer the same way and differ only in which of the two they read, so the walk and the two
   * predicates live here once rather than being restated per caller.
   *
   * No recursion: a filler is one level below a carried item and no set item is socketable.
   */
  private *carriedSetPieces(
    viewer: Unit,
  ): Generator<{ unit: Unit; piece: SetItemRecord; owned: boolean; worn: boolean }> {
    for (const carried of viewer.items) {
      // GetSetItem 0x486770 takes quality 5 (0x486790) that is IDENTIFIED (CheckItemFlag 0x10,
      // 0x4867a2). Every set item drops unidentified, so a sibling just picked up is the normal
      // case and the game paints it red.
      if (carried.quality !== QualitySet) {
        continue;
      }

      // D2R's mask, ITEMS_GetSetItemsMask 0x14022eb70, has no identified test
      // (0x14022ec4e-0x14022ec75), so an unidentified worn sibling still lights its bit while only
      // the piece list's ownership walk (0x1401d3889) refuses it.
      const owned = isOwned(carried);
      // Grid type 3, which is what the worn mask requires. INVENTORY_PlaceItemInGrid stamps a body
      // item as `(bodyLoc >= 11) ? 4 : 3` (0x63b1e2), and 11/12 are the swap pair. The mask
      // additionally refuses flag 0x100 and flag 0x4000 (0x62a446) — a broken piece grants no
      // bonus even while worn, and it is already drawn red by name.
      const worn = isWorn(carried) && (owned || this.data.isResurrected);
      if (!owned && !worn) {
        continue;
      }

      const piece = this.sets.pieceAt(carried.fileIndex);
      if (piece === null || piece.slot < 0) {
        continue;
      }

      yield { unit: carried, piece, owned, worn };
    }
  }

  /**
   * The same reconstruction as `ranges`, with the earned sets taken FROM THE VIEWER rather than
   * listed by hand — sharing `setStateOf`'s worn-piece rule so the two entry points cannot disagree
   * about which tiers a character has.
   *
   * In D2R the Defense span also counts the viewer's ops 4/5, as the Defense line does.
   */
  rangesForViewer(item: Unit, viewer: Unit | null): ItemRollRanges {
    requireUnit(item, 'item');

    return this.rangesWith(item, this.earnedSetIdsOf(viewer), this.levelScalingStat(viewer));
  }

  /**
   * The weapon-damage numbers the tooltip would draw, as numbers rather than as a formatted line.
   * Socket fillers are folded in, exactly as `render` folds them.
   *
   * The viewer matters for one thing only: BARBARIAN_CheckItemData_b1or2Handed_isTrue (0x62a1e0)
   * gives a Barbarian holding a `1or2handed` weapon BOTH a two-hand and a one-hand line, where
   * everyone else gets one. Pass null and you get the single line.
   *
   * Empty `lines` means the item draws no damage line — see `ItemDamage` for what that covers, and
   * for the three parts of INV_CalcWeaponDamageRange this does not reproduce.
   */
  damage(item: Unit, viewer: Unit | null = null): ItemDamage {
    requireUnit(item, 'item');

    const composed = this.compose(item, viewer, {}, true);

    return { lines: composed.sections.weaponDamageValues() };
  }

  /**
   * What the item's stats ADD UP TO — its base array, its own affix / unique / setitems / runeword
   * nodes, what its socket fillers grant, and op 13 folded in. One entry per (stat, layer), in the
   * raw encoding the record carries.
   *
   * This is the question a stored item answers, and it is NOT the one `render` answers. A gem or
   * rune arrives with an empty stat chain, so without this a caller has no way to see that an Um
   * grants the helm it sits in `All Resistances +15`; and an item's own Defense is split across its
   * base array and its affixes with the total written down nowhere, so `31` reads 76 and 45 rather
   * than 121.
   *
   * Set BONUSES are excluded by default — they belong to the wearer's other pieces rather than to
   * this item.
   */
  // Pass an ITEM. `Unit.items` carries two relations — socket fillers on an item, carried gear on
  // a wearer — and this reads it as the first, so handing it a PLAYER folds every carried item in
  // as though it were socketed.
  mergedStats(item: Unit, options: MergedStatsOptions | null = {}): ItemMergedStats {
    requireUnit(item, 'item');

    const opts = options ?? {};
    const includeSockets = opts.includeSockets ?? true;

    const view =
      (opts.includeSetBonuses ?? false) ? ItemStatView.equipped() : ItemStatView.forSale();

    // BOTH filler channels, because they are disjoint and each covers what the other cannot. The
    // VIEW walks a filler's own captured stat lists, which is the only place a JEWEL's affixes
    // live; contributions synthesises from gems.txt and returns nothing for any filler that already
    // carries stats, precisely so the two cannot double-count. The synthesis alone reaches neither
    // a jewel nor a server-side capture's fillers.
    view.includeSockets = includeSockets;

    let merged = ItemStatReader.reconstructView(item, view);
    const baseStats = ItemStatReader.reconstructView(item, ItemStatView.baseOnly());

    if (includeSockets) {
      merged = addInto(merged, this.socketStats.contributions(item));
    }

    // dropPercents false: `ac%` and the enhanced-damage pair are drawn as their own lines, so a
    // caller indexing modifiers wants them beside the target they resolved onto.
    ItemStatOps.resolve(merged, baseStats, this.data.itemStatCost, false);

    const stats: MergedStat[] = [];
    const packed = new Set<number>();

    for (const key of [...merged.keys()].sort((a, b) => a - b)) {
      const statId = ItemStatReader.statFromKey(key);

      if (isPackedStat(statId)) {
        packed.add(statId);
        continue;
      }

      const value = merged.get(key) ?? 0;
      if (value !== 0) {
        stats.push({ statId, layer: ItemStatReader.layerFromKey(key), value });
      }
    }

    return {
      stats,
      excludedPackedStats: [...packed].sort((a, b) => a - b),
    };
  }

  /**
   * What ONE filler grants the host it sits in, so a caller can store it against the filler rather
   * than only against the total. A gem or rune is synthesised from gems.txt keyed by the host's
   * `gemapplytype`, which is why the host is needed; a JEWEL carries its own affixes instead and
   * those are what come back.
   *
   * The slot is items.txt `gemapplytype`, and a row that takes no sockets at all still reads 0
   * there — the weapon column — so a non-empty result is NOT evidence that the host is socketable.
   * 235 of the 659 rows with a usable gemapplytype have `gemsockets` 0. Ask `items` for
   * `gemsockets` if that is the question. Empty only when the row's gemapplytype is outside 0..2.
   */
  socketFillerStats(filler: Unit, host: Unit): readonly MergedStat[] {
    requireUnit(filler, 'filler');
    requireUnit(host, 'host');

    const slot = this.socketStats.slotFor(host);
    if (slot < 0) {
      return [];
    }

    let contribution = this.socketStats.contribution(filler, slot);
    if (contribution.size === 0) {
      // A jewel's mods are captured on the jewel itself, so synthesising would count them twice;
      // its own modifier view is what it contributes.
      contribution = ItemStatReader.reconstructView(filler, ItemStatView.modifiers());
    }

    const stats: MergedStat[] = [];
    for (const key of [...contribution.keys()].sort((a, b) => a - b)) {
      const statId = ItemStatReader.statFromKey(key);
      const value = contribution.get(key) ?? 0;

      if (!isPackedStat(statId) && value !== 0) {
        stats.push({ statId, layer: ItemStatReader.layerFromKey(key), value });
      }
    }

    return stats;
  }
  /**
   * The span each of the item's stats could have rolled within, rebuilt from the tables its own
   * record points at — the affix ids it stores, its UniqueItems or SetItems row, its runeword, its
   * superior modifier and its socket fillers, plus the base Defense roll.
   *
   * Like `breakdown` this is a capability the game does not have, so it cannot be checked against
   * the original. What it CAN be checked against is the item's own recorded values, which must fall
   * inside the spans claimed for them — `outOfRange` is empty whenever that holds.
   *
   * Set BONUSES are excluded: they belong to the worn set rather than to this item. Pass
   * `earnedSetIds` to fold them in, or use `rangesForViewer` to take them from a viewer.
   */
  ranges(item: Unit, earnedSetIds: readonly number[] | null = null): ItemRollRanges {
    requireUnit(item, 'item');

    return this.rangesWith(item, earnedSetIds, null);
  }

  private rangesWith(
    item: Unit,
    earnedSetIds: readonly number[] | null,
    viewerStat: ((statId: number) => number) | null,
  ): ItemRollRanges {
    // Not equipped, matching breakdown's socket view: an equipped host's fillers are discarded by
    // recalc, which would drop the very properties being ranged.
    return this.rangesReconstructor.reconstruct(
      ItemRecordReader.readIdentity(item),
      this.recordedForComparison(item, viewerStat),
      this.allSocketProperties(item),
      earnedSetIds,
      true,
      true,
      TooltipEngine.earnedTierStates(item),
      viewerStat,
    );
  }

  /**
   * What `ItemRollRanges.outOfRange` and `ItemRollRanges.unattributed` are checked against: the
   * item's own modifiers, plus the DEFENSE total.
   *
   * Defense is the one stat whose span includes a base roll, and the modifier view has no base
   * group — so stat 31 was absent from the comparand and the check silently skipped the only stat
   * that could disagree with its span. A Skin of the Vipermagi reading "Defense: 279 [244-277]"
   * (Serpentskin 111..126 under a fixed 120% ED gives 244..277, so 279 needs a base of 127)
   * reported outOfRange empty, which is the opposite of the signal it exists to give.
   *
   * The total is the op-resolved equipped value — the number the Defense line draws — because the
   * span is op-resolved too. Both halves count the socket fillers, as the span does.
   */
  private recordedForComparison(
    item: Unit,
    viewerStat: ((statId: number) => number) | null,
  ): Map<number, number> {
    const recorded = this.modifiersWithFillers(item);

    const equipped = addInto(
      ItemStatReader.reconstructView(item, ItemStatView.equipped()),
      this.socketStats.contributions(item),
    );
    const baseStats = ItemStatReader.reconstructView(item, ItemStatView.baseOnly());

    const preOp = new Map<number, number>(equipped);
    ItemStatOps.resolve(equipped, baseStats, this.data.itemStatCost);
    if (viewerStat !== null) {
      ItemStatOps.resolveLevelScaled(
        equipped,
        preOp,
        this.data.itemStatCost.levelScaledEntries,
        viewerStat,
      );
    }

    const key = ItemStatReader.packStatKey(0, StatDefense);

    const total = equipped.get(key);
    if (total !== undefined) {
      recorded.set(key, total);
    }

    return recorded;
  }

  /**
   * What every filler contributes, as properties. A gem or rune lends the host its gems.txt mods; a
   * JEWEL lends its own affix rolls, which gems.txt knows nothing about.
   *
   * Both belong here because the merged render draws ONE line per stat holding the SUM — so its span
   * has to be the sum of both spans. Leaving the jewel out gave a line reading
   * "Fire Resist +28% [11-20]", where 28 was item plus jewel but 11-20 was the item alone.
   */
  private allSocketProperties(item: Unit): ItemProperty[] {
    const properties: ItemProperty[] = [];

    const slot = this.socketStats.slotFor(item);
    if (slot < 0) {
      return properties;
    }

    for (const filler of item.items) {
      // A gem or rune rolls from gems.txt even when a server capture hands over the list
      // ITEMS_ApplyGemOrRuneAndRefreshSets assigned to it (0x1400a6772); anything else is a jewel,
      // whose affixes are the roll.
      if (this.rangedFromGemsTxt(filler)) {
        properties.push(...this.socketStats.gemsTxtProperties(filler, slot));
        continue;
      }

      properties.push(
        ...this.rangesReconstructor.ownProperties(ItemRecordReader.readIdentity(filler)),
      );
    }

    return properties;
  }

  /**
   * Whether a filler's spans come from gems.txt rather than from its own affixes. D2R: any gem or
   * rune, since a server capture carries the list ITEMS_ApplyGemOrRuneAndRefreshSets assigned to the
   * filler (0x1400a6772) yet rolled it from gems.txt. 1.14d keeps the uncaptured-only rule, so its
   * output does not move with this D2R fix.
   */
  private rangedFromGemsTxt(filler: Unit): boolean {
    return this.data.isResurrected
      ? this.socketStats.isGemOrRune(filler)
      : this.socketStats.isUncapturedGemOrRune(filler);
  }

  /**
   * The item's modifiers with every filler's: the captured lists, plus the gems.txt synthesis for a
   * gem or rune that arrived without one.
   */
  private modifiersWithFillers(item: Unit): Map<number, number> {
    return addInto(
      ItemStatReader.reconstructView(item, ItemStatView.modifiers()),
      this.socketStats.contributions(item),
    );
  }

  /**
   * The item's modifiers split by where they come from, for a "hold shift" view. This is a
   * capability the game does not have — it never draws these separately — so unlike `render` it
   * cannot be checked against the original. What it does guarantee is that every line is produced
   * by the same traced writers; only the stat SELECTION differs, and each selection is one of the
   * views the engine itself uses.
   */
  breakdown(
    item: Unit,
    viewer: Unit | null = null,
    options: TooltipOptions | null = {},
  ): TooltipBreakdown {
    requireUnit(item, 'item');
    options = options ?? {};

    // The item's own reconstruction annotates three of the four buckets, WITHOUT sockets — those
    // buckets show the item's own values. The socket bucket gets its own, built from the fillers'
    // properties, because the item's spans do not describe what a gem contributes.
    const own =
      (options.ranges ?? null) !== null ? this.buildRangeAnnotation(item, options, false) : null;

    const sockets =
      (options.ranges ?? null) !== null ? this.buildSocketRangeAnnotation(item, options) : null;

    return {
      base: this.describe(
        item,
        viewer,
        options,
        ItemStatReader.reconstructView(item, ItemStatView.baseOnly()),
        own,
      ),
      magic: this.describe(
        item,
        viewer,
        options,
        ItemStatReader.reconstructView(item, itemOwnMods()),
        own,
      ),
      sockets: this.describe(
        item,
        viewer,
        options,
        socketContributions(item, this.socketStats),
        sockets,
      ),
      setBonuses: this.describe(
        item,
        viewer,
        options,
        ItemStatReader.reconstructView(item, ItemStatView.setBonuses(false)),
        own,
      ),
    };
  }

  private describe(
    item: Unit,
    viewer: Unit | null,
    options: TooltipOptions,
    selected: Map<number, number>,
    annotation: ((shownStats: readonly number[], layer: number) => string | null) | null = null,
  ): readonly ItemTooltipLine[] {
    const composed = this.compose(item, viewer, options, true);

    // The composer built for THIS selection, so the generator's value source and the block's
    // colour carry match what a full render of the same stats would produce.
    const composer = new ItemTooltipComposer(
      composed.sections,
      composed.sections.createModifierGenerator(selected),
    );

    if (annotation !== null) {
      composer.rangeAnnotation = annotation;
      composer.rangeColor = options.ranges?.color ?? ItemTooltipColor.SocketedOrEthereal;
    }

    return composer.composeModifiersOnly(selected);
  }

  private compose(
    item: Unit,
    viewer: Unit | null,
    options: TooltipOptions,
    includeSockets: boolean,
  ): Composed {
    const identity = ItemRecordReader.readIdentity(item);
    const player: ItemViewer | null = viewer === null ? null : ItemRecordReader.readViewer(viewer);

    const equipped = ItemStatView.equipped();
    const modifiers = ItemStatView.modifiers();
    equipped.includeSockets = includeSockets;
    modifiers.includeSockets = includeSockets;

    let stats = ItemStatReader.reconstructView(item, equipped);
    const baseStats = ItemStatReader.reconstructView(item, ItemStatView.baseOnly());
    let modifierStats = ItemStatReader.reconstructView(item, modifiers);

    // A client capture hands over gems and runes with no stat chain — the mods are assigned in
    // D2Common/D2Game and the client only ever sees the host's merged result. Rebuild them from
    // gems.txt so the host's blue block is not silently short of its fillers.
    if (includeSockets) {
      const synthesised = this.socketStats.contributions(item);
      stats = addInto(stats, synthesised);
      modifierStats = addInto(modifierStats, synthesised);
    }

    // The capture is leaf-per-list, so op 13 is folded back in here rather than by the producer.
    // Without it every by-time stat reads its unresolved value.
    const preOp = new Map<number, number>(stats);
    ItemStatOps.resolve(stats, baseStats, this.data.itemStatCost);

    // D2R reads Defense and damage with the item attached to the viewer, which re-runs ops 4/5
    // against it — only a player or monster (0x14020c589-0x14020c593).
    if (
      this.data.isResurrected &&
      player !== null &&
      (player.unitType === 0 || player.unitType === 1)
    ) {
      ItemStatOps.resolveLevelScaled(stats, preOp, this.data.itemStatCost.levelScaledEntries, id =>
        player.stat(id),
      );
    }

    const socketUnits: ItemUnit[] = includeSockets ? ItemRecordReader.readSocketUnits(item) : [];

    const sections = new RecordSections(
      this.data,
      this.items,
      this.types,
      identity,
      player,
      stats,
      includeSockets ? ItemStatReader.readSockets(item) : new Map<number, number>(),
      baseStats,
      socketUnits,
      options.clientPlayer === null || options.clientPlayer === undefined
        ? null
        : ItemRecordReader.readViewer(options.clientPlayer),
      this.sectionTables,
    );

    const context = sections.createContext(
      options.difficulty ?? 0,
      options.desecratedZonesEnabled ?? false,
    );
    context.shopMode = options.shopMode ?? 0;

    return {
      sections,
      composer: new ItemTooltipComposer(sections, sections.createModifierGenerator(modifierStats)),
      context,
      kind: ItemTooltipComposer.classify(context),
      modifierStats,
      identity,
      viewer: player,
      stats,
    };
  }
}
