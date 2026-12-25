import type { TaxPricingMode } from '@prisma/client';
import { AppError } from '../../shared/types.js';

export interface PricableModifierOption {
  id: string;
  groupId: string;
  groupName: string;
  name: string;
  priceDeltaPaise: number;
  isAvailable: boolean;
  isArchived: boolean;
}

export interface PricableModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isArchived: boolean;
}

export interface PricableMenuItem {
  id: string;
  name: string;
  basePricePaise: number;
  gstRateBps: number | null;
  hsnSacCode: string | null;
  prepTimeMin: number;
  isAvailable: boolean;
  isArchived: boolean;
  attachedGroups: PricableModifierGroup[];
  availableOptions: PricableModifierOption[];
}

export interface OrderItemRequestInput {
  menuItemId: string;
  quantity: number;
  modifierOptionIds: string[];
  itemNote?: string | undefined;
}

export interface ComputedOrderItem {
  menuItemId: string;
  itemNameSnapshot: string;
  unitPricePaiseSnapshot: number;
  quantity: number;
  modifiersTotalPaise: number;
  taxRateBpsSnapshot: number;
  cgstPaiseSnapshot: number;
  sgstPaiseSnapshot: number;
  hsnSacSnapshot: string | null;
  lineTotalPaise: number;
  prepTimeMinSnapshot: number;
  itemNote: string | null;
  modifiers: Array<{
    modifierOptionId: string;
    groupNameSnapshot: string;
    optionNameSnapshot: string;
    priceDeltaPaiseSnapshot: number;
  }>;
}

export interface ComputedOrderPricing {
  items: ComputedOrderItem[];
  subtotalPaise: number;
  taxTotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  maxPrepTimeMin: number;
  taxPricingModeSnapshot: TaxPricingMode;
}

function splitGstPaise(taxPaise: number): { cgst: number; sgst: number } {
  const cgst = Math.floor(taxPaise / 2);
  return { cgst, sgst: taxPaise - cgst };
}

/**
 * Pure server-side integer-paise pricing & tax engine.
 * ZERO floating-point arithmetic for currency totals (BR-09).
 */
export function computeOrderPricing(input: {
  requests: OrderItemRequestInput[];
  menuMap: Map<string, PricableMenuItem>;
  taxEnabled: boolean;
  taxPricingMode: TaxPricingMode;
  defaultGstBps: number;
  deliveryFeePaise: number;
}): ComputedOrderPricing {
  if (input.requests.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order must contain at least one item.');
  }

  let subtotalPaise = 0;
  let taxTotalPaise = 0;
  let maxPrepTimeMin = 1;
  const computedItems: ComputedOrderItem[] = [];

  for (const req of input.requests) {
    const item = input.menuMap.get(req.menuItemId);
    if (!item || item.isArchived) {
      throw new AppError(404, 'NOT_FOUND', 'One or more requested menu items were not found.');
    }
    if (!item.isAvailable) {
      throw new AppError(422, 'ITEM_UNAVAILABLE', `${item.name} is currently unavailable.`);
    }

    // Deduplicate modifierOptionIds to avoid double-charging accidental repeats
    const uniqueOptionIds = [...new Set(req.modifierOptionIds)];
    const optionMap = new Map(item.availableOptions.map((o) => [o.id, o]));
    const selectedOptions: PricableModifierOption[] = [];

    for (const optId of uniqueOptionIds) {
      const opt = optionMap.get(optId);
      if (!opt || opt.isArchived) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier option selected.');
      }
      if (!opt.isAvailable) {
        throw new AppError(422, 'ITEM_UNAVAILABLE', `${opt.name} is currently unavailable.`);
      }
      selectedOptions.push(opt);
    }

    // Validate minSelect / maxSelect for every active modifier group attached to this item.
    for (const grp of item.attachedGroups) {
      if (grp.isArchived) continue;
      const count = selectedOptions.filter((o) => o.groupId === grp.id).length;
      if (count < grp.minSelect || count > grp.maxSelect) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `Modifier group "${grp.name}" requires between ${grp.minSelect} and ${grp.maxSelect} selection(s).`,
        );
      }
    }

    const modifiersTotalPaise = selectedOptions.reduce((sum, o) => sum + o.priceDeltaPaise, 0);
    const unitWithMods = item.basePricePaise + modifiersTotalPaise;
    const lineBase = unitWithMods * req.quantity;
    const rateBps = input.taxEnabled ? (item.gstRateBps ?? input.defaultGstBps) : 0;

    let taxPaise = 0;
    let lineTotalPaise = lineBase;
    if (rateBps > 0) {
      if (input.taxPricingMode === 'EXCLUSIVE') {
        taxPaise = Math.round((lineBase * rateBps) / 10000);
        lineTotalPaise = lineBase + taxPaise;
      } else {
        // INCLUSIVE: tax is embedded inside the menu price
        taxPaise = Math.round((lineBase * rateBps) / (10000 + rateBps));
        lineTotalPaise = lineBase;
      }
    }

    const { cgst, sgst } = splitGstPaise(taxPaise);
    subtotalPaise += lineBase;
    taxTotalPaise += taxPaise;
    if (item.prepTimeMin > maxPrepTimeMin) {
      maxPrepTimeMin = item.prepTimeMin;
    }

    computedItems.push({
      menuItemId: item.id,
      itemNameSnapshot: item.name,
      unitPricePaiseSnapshot: item.basePricePaise,
      quantity: req.quantity,
      modifiersTotalPaise,
      taxRateBpsSnapshot: rateBps,
      cgstPaiseSnapshot: cgst,
      sgstPaiseSnapshot: sgst,
      hsnSacSnapshot: item.hsnSacCode,
      lineTotalPaise,
      prepTimeMinSnapshot: item.prepTimeMin,
      itemNote: req.itemNote?.trim() || null,
      modifiers: selectedOptions.map((o) => ({
        modifierOptionId: o.id,
        groupNameSnapshot: o.groupName,
        optionNameSnapshot: o.name,
        priceDeltaPaiseSnapshot: o.priceDeltaPaise,
      })),
    });
  }

  const deliveryFeePaise = input.deliveryFeePaise;
  const totalPaise =
    input.taxPricingMode === 'EXCLUSIVE'
      ? subtotalPaise + taxTotalPaise + deliveryFeePaise
      : subtotalPaise + deliveryFeePaise;

  return {
    items: computedItems,
    subtotalPaise,
    taxTotalPaise,
    deliveryFeePaise,
    totalPaise,
    maxPrepTimeMin,
    taxPricingModeSnapshot: input.taxPricingMode,
  };
}
