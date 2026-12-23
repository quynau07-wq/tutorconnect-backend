import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rankings} from '../dist/domain/rankings.js';

const users=[{id:'t',role:'tutor'},{id:'u',role:'student'},{id:'s',role:'student',usageRole:'LINKED_STUDENT'},{id:'z',role:'tutor'}];
const group={userId:'u',tutorId:'t',groupId:'a00',status:'ACTIVE',createdAt:20};
const paid={userId:'u',contractId:'a',status:'paid',amount:200000,createdAt:30};
test('Một tổ hợp chỉ tính một lượt, loại gói hủy và lời mời chưa nhận',()=>{
  const [t,u,z,...others]=rankings(users,[
    ...['a','b','c'].map(id=>({...group,id})),
    {...group,id:'d',groupId:'d',status:'INVITED'},
    {...group,id:'e',groupId:'e',status:'CANCELLED'}
  ],[paid,{...paid,amount:400000,refunded:100000},{...paid,status:'failed'}]);
  assert.deepEqual([t.orders,t.bookings,u.gross-u.refunded,z.bookings,others.length],[3,1,500000,0,0]);
});
test('Phân biệt đơn hết hạn, chưa thanh toán buổi đầu và chờ trả phần còn lại',()=>{
  const first={...group,status:'WAIT_FIRST_PAYMENT',firstAmount:100000,reservationExpiresAtMs:50};
  const [,u]=rankings(users,[
    {...first,id:'a'}, {...first,id:'b'}, {...first,id:'c',groupId:'old',reservationExpiresAtMs:25},
    {...group,id:'d',groupId:'next',status:'WAIT_BALANCE',remainingAmount:300000,decisionDeadlineMs:60},
    {...group,id:'e',groupId:'expired',status:'WAIT_BALANCE',decisionDeadlineMs:25}
  ],[],undefined,40);
  assert.deepEqual([u.pending,u.due,u.lines.filter(l=>l.unpaidFirst).length,u.everPaid],[2,500000,3,false]);
});
test('Hoàn đủ, ngoài kỳ hoặc thiếu hợp đồng vẫn ghi nhận lịch sử trả tiền',()=>{
  const [,u]=rankings(users,[{...group,id:'a'}],[{...paid,refunded:200000}]);
  assert.equal(u.gross-u.refunded,0);
  assert.equal(u.everPaid,true);
  const [,before]=rankings(users,[],[paid],{fromMs:40,toMs:50});
  assert.equal(before.everPaid,true);
  assert.equal(before.gross,0);
  const [,old]=rankings(users,[],[{...paid,id:'old'}]);
  assert.equal(old.gross,200000);
  assert.equal(old.orders,0);
});
