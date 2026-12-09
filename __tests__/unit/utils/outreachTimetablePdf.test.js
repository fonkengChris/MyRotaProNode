const { buildOutreachWeeks, mondayOf, initialsOf, clientNameFromHome } = require('../../../utils/outreachTimetablePdf');

const home = { _id: 'h1', name: 'Nottingham Community Outreach' };
const su = (id, name) => ({ _id: id, name });
const staff = (name, extra = {}) => ({ user_id: { name }, status: 'assigned', ...extra });
const shift = (o) => ({ home_id: home, service_user_id: null, assigned_staff: [], ...o });

describe('outreach timetable grid', () => {
  test('mondayOf snaps any date to its Monday', () => {
    expect(mondayOf('2026-11-08')).toBe('2026-11-02');
    expect(mondayOf('2026-11-02')).toBe('2026-11-02');
    expect(mondayOf('nope')).toBeNull();
  });

  test('initials come from the service user name, never the city', () => {
    expect(initialsOf('Aaron Francis', 'Nottingham')).toBe('AF');
    expect(initialsOf('Aaron Francis Nottingham', 'Nottingham')).toBe('AF');
    expect(initialsOf('Aaron Francis (Derby)', 'Derby')).toBe('AF');
    expect(initialsOf('Derby Aaron Francis', 'derby')).toBe('AF');
    expect(initialsOf('Mary-Jane Smith', 'Derby')).toBe('MJS');
  });

  test('one row per slot + client, cells read "client/first names", unfilled shows "client/"', () => {
    const ar = su('a', 'Amy Reed');
    const ki = su('k', 'Kim Ince');
    const shifts = [
      shift({ date: '2026-11-03', start_time: '08:00', end_time: '09:00', service_user_id: ar, assigned_staff: [staff('Seun Ade')] }),
      shift({ date: '2026-11-04', start_time: '08:00', end_time: '09:00', service_user_id: ar, assigned_staff: [staff('Franklin O'), staff('Sam Lee')] }),
      shift({ date: '2026-11-06', start_time: '09:30', end_time: '10:00', service_user_id: ki }),
      // drafts and declines are not shown
      shift({ date: '2026-11-05', start_time: '08:00', end_time: '09:00', service_user_id: ar,
        assigned_staff: [staff('Draft Person', { is_draft: true }), staff('No Way', { status: 'declined' })] }),
      // next week: not in a 1-week export
      shift({ date: '2026-11-10', start_time: '08:00', end_time: '09:00', service_user_id: ar, assigned_staff: [staff('Seun Ade')] }),
    ];
    const { weeks, legend } = buildOutreachWeeks(shifts, { startDate: '2026-11-02', weeks: 1 });
    expect(weeks).toHaveLength(1);
    const [w] = weeks;
    expect(w.days[0]).toBe('2026-11-02');
    expect(w.rows.map((r) => `${r.label} ${r.client.label}`)).toEqual(['8.00-9.00 AR', '9.30-10.00 KI']);
    const arRow = w.rows[0];
    expect(arRow.cells.get('2026-11-03')).toEqual(['Seun']);
    expect(arRow.cells.get('2026-11-04')).toEqual(['Franklin', 'Sam']);
    expect(arRow.cells.get('2026-11-05')).toEqual([]);
    expect(w.rows[1].cells.get('2026-11-06')).toEqual([]);
    expect(legend.map((c) => c.label).sort()).toEqual(['AR', 'KI']);
  });

  test('clients sharing initials get distinct labels and colours', () => {
    const shifts = [
      shift({ date: '2026-11-02', start_time: '08:00', end_time: '09:00', service_user_id: su('1', 'Amy Reed') }),
      shift({ date: '2026-11-02', start_time: '08:00', end_time: '09:00', service_user_id: su('2', 'Anna Roberts') }),
    ];
    const { weeks, legend } = buildOutreachWeeks(shifts, { startDate: '2026-11-02', weeks: 2 });
    expect(legend.map((c) => c.label)).toEqual(['AR', 'AR2']);
    expect(legend[0].colour).not.toEqual(legend[1].colour);
    expect(weeks[0].rows).toHaveLength(2);
    expect(weeks[1].rows).toHaveLength(0);
  });

  test('per-client homes: client comes from the home name without "Outreach" or the city', () => {
    expect(clientNameFromHome('Outreach Nottingham AG', 'Nottingham')).toBe('AG');
    expect(clientNameFromHome('Derby Outreach - Aaron Francis', 'Derby')).toBe('Aaron Francis');
    expect(clientNameFromHome('Outreach Nottingham', 'Nottingham')).toBe('');

    const ag = { _id: 'h-ag', name: 'Outreach Nottingham AG' };
    const af = { _id: 'h-af', name: 'Outreach Nottingham Aaron Francis' };
    const kw = { _id: 'h-kw', name: 'Outreach Nottingham KW' };
    const { weeks, legend } = buildOutreachWeeks(
      [
        shift({ home_id: ag, date: '2026-12-07', start_time: '08:00', end_time: '08:30', assigned_staff: [staff('Tinashe M')] }),
        shift({ home_id: af, date: '2026-12-07', start_time: '09:00', end_time: '10:00' }),
        shift({ home_id: kw, date: '2026-12-07', start_time: '10:00', end_time: '11:00' }),
      ],
      { startDate: '2026-12-07', weeks: 1, city: 'Nottingham', homeClients: new Map([['h-kw', 'Kemi Williams']]) }
    );
    expect(weeks[0].rows.map((r) => r.client.label)).toEqual(['AG', 'AF', 'KW']);
    expect(legend.find((c) => c.label === 'KW').name).toBe('Kemi Williams');
    expect(new Set(legend.map((c) => c.colour.fill)).size).toBe(3);
  });

  test('shifts with no service user and no client in the home name get no initials', () => {
    const { weeks, legend } = buildOutreachWeeks(
      [shift({ date: '2026-11-02', start_time: '10:00', end_time: '11:00', assigned_staff: [staff('Tinashe M')] })],
      { startDate: '2026-11-02', weeks: 1, city: 'Nottingham' }
    );
    expect(weeks[0].rows[0].client.label).toBe('');
    expect(legend).toHaveLength(0);
  });
});
