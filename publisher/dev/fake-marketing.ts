/**
 * A pretend Marketing API for click-to-WhatsApp campaigns, shared by the pretend Meta server (dev/fake-meta-ads.ts) and by tests
 * (which route fetch to it). It refuses a request that does not have the fields Meta's "Ads that click to WhatsApp" guide requires, so a
 * test fails when our request shape drifts. It proves OUR side works; it cannot prove Meta accepts it. It spends nothing.
 */

export interface FakeObject {
  id: string;
  kind: 'campaign' | 'adset' | 'creative' | 'ad';
  fields: Record<string, string>;
  status: string;
}

export class FakeMarketing {
  readonly objects = new Map<string, FakeObject>();
  readonly images = new Map<string, number>();
  /** Per ad id: what Meta would report for the campaign's dates. Tests and the local server fill it in. */
  readonly insights = new Map<string, { spend: number; impressions: number; reach: number; clicks: number; chats: number }>();
  /** Ids (or kinds) that must answer with an error, to test failures: "adset", or a full id. */
  readonly failing = new Set<string>();
  /** The effective status Meta reports instead of the one we set, per id (e.g. WITH_ISSUES after a rejection). */
  readonly effective = new Map<string, string>();
  readonly calls: string[] = [];
  private counter = 1000;

  private readonly adAccount: string;
  private readonly token: string;

  constructor(adAccount: string, token: string) {
    this.adAccount = adAccount;
    this.token = token;
  }

  private id(): string {
    this.counter += 1;
    return String(this.counter * 7919);
  }

  /** Answers one request, as [status, body]. `fields` holds query and form values together. */
  handle(method: string, pathname: string, fields: Record<string, string>, imageBytes?: number): [number, unknown] {
    this.calls.push(`${method} ${pathname}`);
    const refuse = (message: string, status = 400): [number, unknown] => [status, { error: { message, type: 'OAuthException' } }];
    if (fields['access_token'] !== this.token) return refuse('Invalid OAuth access token.', 401);
    const act = new RegExp(`^/act_${this.adAccount}/(campaigns|adsets|adimages|adcreatives|ads|insights)$`).exec(pathname);

    if (method === 'GET' && pathname === '/search') {
      if (fields['type'] !== 'adgeolocation') return refuse('type must be adgeolocation');
      const q = (fields['q'] ?? '').toLowerCase();
      return [200, { data: q.startsWith('pune') ? [{ key: '2316659', name: 'Pune', region: 'Maharashtra', country_code: 'IN', type: 'city' }] : [] }];
    }
    if (method === 'POST' && act) {
      const what = act[1] as string;
      if (this.failing.has(what)) return refuse(`${what} refused (test)`);
      if (what === 'adimages') {
        if (!imageBytes) return refuse('no picture was sent');
        const hash = `hash${this.images.size + 1}`;
        this.images.set(hash, imageBytes);
        return [200, { images: { 'ad.jpg': { hash } } }];
      }
      if (what === 'campaigns') {
        if (!fields['name']) return refuse('name is required');
        if (fields['objective'] !== 'OUTCOME_ENGAGEMENT') return refuse('objective must be OUTCOME_ENGAGEMENT for click-to-WhatsApp here');
        if (fields['special_ad_categories'] === undefined) return refuse('special_ad_categories is required');
        if (fields['is_adset_budget_sharing_enabled'] !== 'false' && fields['is_adset_budget_sharing_enabled'] !== 'true') return refuse('You must specify True or False in the field is_adset_budget_sharing_enabled');
        if (fields['status'] !== 'PAUSED') return refuse('this test Meta only accepts campaigns created PAUSED');
        return this.make('campaign', fields);
      }
      if (what === 'adsets') {
        for (const key of ['name', 'campaign_id', 'targeting', 'promoted_object']) if (!fields[key]) return refuse(`${key} is required`);
        if (fields['destination_type'] !== 'WHATSAPP' && fields['destination_type'] !== 'MESSENGER') return refuse('destination_type must be WHATSAPP or MESSENGER');
        if (fields['optimization_goal'] !== 'CONVERSATIONS') return refuse('optimization_goal must be CONVERSATIONS');
        if (fields['billing_event'] !== 'IMPRESSIONS') return refuse('billing_event must be IMPRESSIONS');
        if (!fields['lifetime_budget'] || !fields['end_time'] || !fields['start_time']) return refuse('a lifetime budget needs start_time and end_time');
        if (fields['daily_budget']) return refuse('send a lifetime budget, not a daily one');
        if (fields['status'] !== 'PAUSED') return refuse('this test Meta only accepts ad sets created PAUSED');
        if (this.objects.get(fields['campaign_id'] ?? '')?.kind !== 'campaign') return refuse('campaign_id is not a campaign');
        const promoted = JSON.parse(fields['promoted_object'] ?? '{}') as { page_id?: string };
        if (!promoted.page_id) return refuse('promoted_object.page_id is required');
        const targeting = JSON.parse(fields['targeting'] ?? '{}') as { geo_locations?: { cities?: Array<{ key?: string; radius?: number; distance_unit?: string }> }; targeting_automation?: { advantage_audience?: number } };
        if (targeting.targeting_automation?.advantage_audience !== 0 && targeting.targeting_automation?.advantage_audience !== 1) return refuse('To create your ad set, you need to enable or disable the Advantage audience feature (targeting_automation.advantage_audience)');
        const city = targeting.geo_locations?.cities?.[0];
        if (!city?.key || !city.radius) return refuse('targeting.geo_locations.cities needs a key and a radius');
        // Meta's rule for a city: 10 to 50 miles (17 to 80 km). The real Meta refused 8 km with "Target location can't be used".
        const miles = city.distance_unit === 'mile' ? city.radius : city.radius / 1.609344;
        if (miles < 10 || miles > 50) return refuse("Target location can't be used: the radius must be 10 to 50 miles");
        return this.make('adset', fields);
      }
      if (what === 'adcreatives') {
        const spec = JSON.parse(fields['object_story_spec'] ?? '{}') as { page_id?: string; link_data?: { image_hash?: string; message?: string; name?: string; call_to_action?: { type?: string; value?: { app_destination?: string } } } };
        const link = spec.link_data;
        if (!spec.page_id || !link) return refuse('object_story_spec needs page_id and link_data');
        if (!link.image_hash || !this.images.has(link.image_hash)) return refuse('link_data.image_hash is not a picture on this ad account');
        if (!link.message || !link.name) return refuse('link_data needs message and name');
        const cta = link.call_to_action;
        const whatsapp = cta?.type === 'WHATSAPP_MESSAGE' && cta.value?.app_destination === 'WHATSAPP';
        const messenger = cta?.type === 'MESSAGE_PAGE' && cta.value?.app_destination === 'MESSENGER';
        if (!whatsapp && !messenger) return refuse('the call to action must be WHATSAPP_MESSAGE (app_destination WHATSAPP) or MESSAGE_PAGE (app_destination MESSENGER)');
        return this.make('creative', fields);
      }
      if (what === 'ads') {
        const creative = JSON.parse(fields['creative'] ?? '{}') as { creative_id?: string };
        if (this.objects.get(fields['adset_id'] ?? '')?.kind !== 'adset') return refuse('adset_id is not an ad set');
        if (!creative.creative_id || this.objects.get(creative.creative_id)?.kind !== 'creative') return refuse('creative.creative_id is not a creative');
        // The button of the ad must open the chat the ad set was made for.
        const wanted = this.objects.get(fields['adset_id'] ?? '')?.fields['destination_type'];
        const button = (JSON.parse(this.objects.get(creative.creative_id)?.fields['object_story_spec'] ?? '{}') as { link_data?: { call_to_action?: { value?: { app_destination?: string } } } }).link_data?.call_to_action?.value?.app_destination;
        if (button !== wanted) return refuse(`the ad's button opens ${button ?? 'nothing'} but its ad set sends people to ${wanted ?? 'nothing'}`);
        if (fields['status'] !== 'PAUSED') return refuse('this test Meta only accepts ads created PAUSED');
        return this.make('ad', fields);
      }
    }
    if (method === 'GET' && act?.[1] === 'insights') {
      const campaign = (JSON.parse(fields['filtering'] ?? '[]') as Array<{ value?: string }>)[0]?.value;
      const ads = [...this.objects.values()].filter((o) => o.kind === 'ad' && this.objects.get(o.fields['adset_id'] ?? '')?.fields['campaign_id'] === campaign);
      return [200, { data: ads.flatMap((a) => {
        const row = this.insights.get(a.id);
        return row ? [{ ad_id: a.id, spend: String(row.spend), impressions: String(row.impressions), reach: String(row.reach), clicks: String(row.clicks), actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: String(row.chats) }] }] : [];
      }) }];
    }
    if (method === 'GET' && pathname === '/') return refuse('The ids query parameter is deprecated in v26.0+.');
    const one = /^\/(\d+)$/.exec(pathname);
    if (method === 'GET' && one) {
      const id = one[1] as string;
      const o = this.objects.get(id);
      if (!o || o.status === 'DELETED') return refuse(`Unsupported get request. Object with ID '${id}' does not exist`);
      // Meta refuses a field the object does not have: a budget and an end time exist on an ad set only.
      const asked = (fields['fields'] ?? '').split(',').filter(Boolean);
      if (o.kind !== 'adset') {
        const bad = asked.find((f) => f === 'lifetime_budget' || f === 'end_time');
        if (bad) return refuse(`(#100) Tried accessing nonexisting field (${bad}) on node type (${o.kind})`);
      }
      const row: Record<string, unknown> = { id };
      for (const f of asked) {
        if (f === 'status') row['status'] = o.status;
        else if (f === 'effective_status') row['effective_status'] = this.effective.get(id) ?? o.status;
        else if (f === 'lifetime_budget' && o.fields['lifetime_budget']) row['lifetime_budget'] = o.fields['lifetime_budget'];
        else if (f === 'end_time' && o.fields['end_time']) row['end_time'] = o.fields['end_time'];
      }
      return [200, row];
    }
    const object = /^\/(\d+)$/.exec(pathname);
    if (method === 'POST' && object) {
      const o = this.objects.get(object[1] as string);
      if (!o) return refuse('object does not exist');
      if (this.failing.has(o.id) || this.failing.has(`status:${o.kind}`)) return refuse('status change refused (test)');
      if (fields['status'] !== 'ACTIVE' && fields['status'] !== 'PAUSED' && fields['status'] !== 'DELETED') return refuse('status must be ACTIVE, PAUSED or DELETED');
      if (o.status === 'DELETED') return refuse('object does not exist', 400);
      o.status = fields['status'];
      return [200, { success: true }];
    }
    return refuse(`no such route ${method} ${pathname}`, 404);
  }

  private make(kind: FakeObject['kind'], fields: Record<string, string>): [number, unknown] {
    const object: FakeObject = { id: this.id(), kind, fields: { ...fields }, status: fields['status'] ?? 'PAUSED' };
    this.objects.set(object.id, object);
    return [200, { id: object.id }];
  }

  /** The objects of one kind, in the order made. */
  all(kind: FakeObject['kind']): FakeObject[] {
    return [...this.objects.values()].filter((o) => o.kind === kind);
  }
}
